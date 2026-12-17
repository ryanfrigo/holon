import { describe, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnPty, dropPendingWrites, type PtySpec } from '../src/pty-spawn.ts'

// The fakes are tiny shell scripts in a temp dir: nothing real is ever started.
const dir = mkdtempSync(join(tmpdir(), 'pty-spawn-'))
const fakeCli = (script: string) => {
  const path = join(dir, `fake-${Math.random().toString(36).slice(2)}.sh`)
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
  return path
}

const spec = (command: string): PtySpec => ({
  command,
  args: [],
  cwd: dir,
  env: { ...process.env } as Record<string, string>,
  cols: 80,
  rows: 24,
})

type Exit = { exitCode: number; signal?: number }
const exited = (p: ReturnType<typeof spawnPty>) => new Promise<Exit>(resolve => p.onExit(e => resolve(e)))

describe('spawnPty()', () => {
  it('runs a fake CLI and streams its output through the pty', async () => {
    const cli = fakeCli('echo FAKE_PTY_OUTPUT_OK')
    const p = spawnPty(spec(cli))
    const out: string[] = []
    p.onData(d => out.push(d))
    expect(p.pid).toBeGreaterThan(0)
    const exit = await exited(p)
    await new Promise(r => setTimeout(r, 50))
    expect(exit.exitCode).toBe(0)
    expect(out.join('').includes('FAKE_PTY_OUTPUT_OK')).toBe(true)
  })

  it('reports a spawn that cannot start by exiting nonzero, not by throwing', async () => {
    const p = spawnPty(spec(join(dir, 'no-such-fake-cli')))
    const exit = await exited(p)
    expect(exit.exitCode).toBe(1)
  })
})

describe('dropPendingWrites()', () => {
  it('empties the write queue of a live pty so a kill flushes nothing', async () => {
    const p = spawnPty(spec(fakeCli('sleep 5')))  // killed below, long-lived on purpose
    p.write('queued input\n')
    dropPendingWrites(p)
    const ws = p as unknown as { _writeStream?: { _writeQueue?: unknown[] } }
    expect(ws._writeStream?._writeQueue?.length).toBe(0)
    p.kill()
    const exit = await exited(p)
    expect(exit.exitCode).not.toBeUndefined()
  })

  it('leaves an object without the node-pty internals untouched', () => {
    expect(() => dropPendingWrites({})).not.toThrow()
    expect(() => dropPendingWrites({ _writeStream: {} })).not.toThrow()
  })
})
