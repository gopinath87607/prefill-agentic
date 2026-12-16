import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, buildSessionHeader } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { JsonlSessionPersistence } from '../src/index.ts'
import { projectDir } from '../src/format.ts'

const temps: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('JsonlSessionPersistence.delete', () => {
  it('deletes the target session directory while keeping the project directory and sibling sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-delete-'))
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-jsonl-cwd-'))
    temps.push(root, cwd)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })

    const targetId = SessionId('delete-me')
    const siblingId = SessionId('keep-me')
    const targetHandle = await ctx.sessionPersistence.create(buildSessionHeader(targetId, { cwd }))
    await targetHandle.flush()
    const siblingHandle = await ctx.sessionPersistence.create(buildSessionHeader(siblingId, { cwd }))
    await siblingHandle.flush()
    await siblingHandle.close()

    const parentDir = projectDir(root, cwd)
    await mkdir(join(parentDir, targetId), { recursive: true })
    await writeFile(join(parentDir, targetId, 'session.lock'), 'lock')

    expect(await ctx.sessionPersistence.delete(targetId)).toBe(true)
    expect(await ctx.sessionPersistence.delete(targetId)).toBe(false)
    expect(await ctx.sessionPersistence.stat(targetId)).toBeUndefined()
    expect(await ctx.sessionPersistence.stat(siblingId)).toBeDefined()
    expect((await stat(parentDir)).isDirectory()).toBe(true)
    await expect(stat(join(parentDir, targetId))).rejects.toThrow()
  })
})
