/**
 * Host cleanup for permanently deleted Sessions: collects attachment digests
 * before log removal, disposes any live Agent/Session so write handles release,
 * emits `api-session/removed` for cold rows, and garbage-collects unreferenced
 * attachment objects afterwards (never deleting objects shared with forks).
 */

import type { Context, Plugin } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'

const ATTACHMENT_ID_PATTERN = /^sha256:[a-f0-9]{64}$/

/** Recursively collect `attachmentId` values from plain JSON event graphs. */
function collectAttachmentIds(value: unknown, into: Set<string>, seen = new WeakSet()): void {
  if (value === null || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectAttachmentIds(item, into, seen)
    return
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'attachmentId' && typeof entry === 'string' && ATTACHMENT_ID_PATTERN.test(entry)) {
      into.add(entry)
    } else {
      collectAttachmentIds(entry, into, seen)
    }
  }
}

/** Collect every attachment id referenced by one live or persisted Session. */
async function collectSessionAttachmentIds(ctx: Context, sessionId: SessionId): Promise<Set<string>> {
  const ids = new Set<string>()
  const live = ctx.sessions.get(sessionId)
  if (live !== undefined) {
    collectAttachmentIds(await live.readEvents(), ids)
    return ids
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) return ids
  const handle = await persistence.open(sessionId, 'read')
  try {
    let offset = 0
    for (;;) {
      const page = await handle.read(offset, 512)
      collectAttachmentIds(page.events, ids)
      offset += page.events.length
      if (page.events.length < 512) break
    }
  } finally {
    await handle.close()
  }
  return ids
}

/**
 * Plugin mounted by `SessionController` to release live Agents and clean
 * unreferenced attachments when `ctx.workspaceRegistry.deleteSession` runs.
 */
export const SessionDeletionCleanup: Plugin.Object<void> = {
  name: 'session-deletion-cleanup',
  inject: ['agents', 'attachments', 'sessions', 'workspaceRegistry'],
  apply(ctx: Context): void {
    const pendingCandidates = new Map<SessionId, Set<string>>()

    ctx.on('workspace/session-deleting', async ({ sessionId }) => {
      try {
        const ids = await collectSessionAttachmentIds(ctx, sessionId)
        if (ids.size > 0) pendingCandidates.set(sessionId, ids)
      } catch (error: unknown) {
        ctx.logger.warn(`session-controller: failed to inspect attachments before deleting "${sessionId}": ${String(error)}`)
      }
      if (ctx.agents.get(sessionId) !== undefined) {
        await ctx.agents.disposeAgent(sessionId)
      }
    })

    ctx.on('workspace/session-deleted', async ({ sessionId }) => {
      ctx.emit('api-session/removed', sessionId)
      const candidates = pendingCandidates.get(sessionId)
      pendingCandidates.delete(sessionId)
      if (candidates === undefined || candidates.size === 0) return
      const referenced = new Set<string>()
      const liveIds = new Set<SessionId>()
      try {
        for (const session of ctx.sessions.list()) {
          liveIds.add(session.id)
          collectAttachmentIds(await session.readEvents(), referenced)
        }
        const persistence = ctx.get('sessionPersistence')
        if (persistence !== undefined) {
          for (const snapshot of await persistence.list()) {
            const otherId = snapshot.header.id
            if (otherId === sessionId || liveIds.has(otherId)) continue
            const otherIds = await collectSessionAttachmentIds(ctx, otherId)
            for (const id of otherIds) referenced.add(id)
          }
        }
      } catch (error: unknown) {
        ctx.logger.warn(`session-controller: skipped attachment GC after deleting "${sessionId}" because scanning remaining sessions failed: ${String(error)}`)
        return
      }
      await ctx.attachments.deleteUnreferencedObjects(candidates, referenced)
    })

    ctx.effect(() => () => {
      pendingCandidates.clear()
    }, 'session-deletion-cleanup.pending')
  },
}
