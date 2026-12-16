import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalAttachmentStore } from '../src/index.ts'

const temps: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('LocalAttachmentStore.deleteUnreferencedObjects', () => {
  it('deletes unreferenced images, verbatim files, and cached request variants while sparing shared objects', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-attach-gc-'))
    temps.push(dshHome)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LocalAttachmentStore, { dshHome })

    const orphanSha = 'a'.repeat(64)
    const sharedSha = 'b'.repeat(64)
    const orphanId = `sha256:${orphanSha}`
    const sharedId = `sha256:${sharedSha}`
    const orphanObj = join(dshHome, 'attachments', 'v1', 'objects', 'aa', orphanSha)
    const orphanFileObj = join(dshHome, 'attachments', 'v1', 'file-objects', 'aa', orphanSha)
    const orphanFileDir = join(dshHome, 'attachments', 'v1', 'files', 'aa', orphanSha)
    const sharedObj = join(dshHome, 'attachments', 'v1', 'objects', 'bb', sharedSha)
    const reqBucket = join(dshHome, 'cache', 'attachments', 'request-images', 'cc')
    const orphanReq = join(reqBucket, 'c'.repeat(64))
    const sharedReq = join(reqBucket, 'd'.repeat(64))

    await mkdir(join(dshHome, 'attachments', 'v1', 'objects', 'aa'), { recursive: true })
    await mkdir(join(dshHome, 'attachments', 'v1', 'file-objects', 'aa'), { recursive: true })
    await mkdir(orphanFileDir, { recursive: true })
    await mkdir(join(dshHome, 'attachments', 'v1', 'objects', 'bb'), { recursive: true })
    await mkdir(reqBucket, { recursive: true })
    await writeFile(orphanObj, 'orphan')
    await writeFile(orphanFileObj, 'orphan-file')
    await writeFile(join(orphanFileDir, 'note.txt'), 'orphan-alias')
    await writeFile(sharedObj, 'shared')
    await writeFile(orphanReq, 'req-orphan')
    await writeFile(`${orphanReq}.src`, orphanId)
    await writeFile(sharedReq, 'req-shared')
    await writeFile(`${sharedReq}.src`, sharedId)

    await ctx.attachments.deleteUnreferencedObjects(new Set([orphanId, sharedId]), new Set([sharedId]))

    await expect(stat(orphanObj)).rejects.toThrow()
    await expect(stat(orphanFileObj)).rejects.toThrow()
    await expect(stat(orphanFileDir)).rejects.toThrow()
    await expect(stat(orphanReq)).rejects.toThrow()
    await expect(stat(`${orphanReq}.src`)).rejects.toThrow()
    expect((await stat(sharedObj)).isFile()).toBe(true)
    expect((await stat(sharedReq)).isFile()).toBe(true)
  })
})
