/**
 * Structural Agent stub for specs that call session-backed helpers directly.
 *
 * @module
 */

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { unsupportedInbox, unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  checkSessionLog, SESSION_FORMAT_VERSION, SessionId, type Session, type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session as SessionImpl } from '@deepseek-ai/dsh-session-store'

/**
 * Create a detached in-memory Session for unit and projection tests.
 * @param id - session identity.
 * @param cwd - working directory recorded in the header.
 * @param meta - optional extra header fields such as `origin`.
 * @returns a writable detached Session.
 */
export function testSession(
  id: string,
  cwd: string,
  meta: Partial<Pick<SessionHeader, 'origin'>> = {},
): Session {
  const sessionId = SessionId(id)
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: sessionId,
    createdAt: 0,
    isSeeded: false,
    cwd,
    ...meta,
  }
  const log = checkSessionLog(sessionId, header, [], undefined, 'snapshot')
  return SessionImpl.fromData(new ArraySessionData(log), { mode: 'create' })
}

/**
 * Build the smallest Agent surface the prefill helpers read.
 * @param subject - session the agent owns.
 * @param id - agent identity.
 * @returns an Agent stub bound to `subject`.
 */
export function sessionAgent(subject: Session, id = 'agent'): Agent {
  return {
    id: SessionId(id),
    options: {},
    session: subject,
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'running',
    ctx: new Context(),
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => { throw new Error('prefill-context must append directly to the open step') },
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}
