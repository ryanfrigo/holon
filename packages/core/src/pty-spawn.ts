// Starting a PTY and its node-pty workarounds, shared by the daemon's Terminal and the terminal host.
import { closeSync, fstatSync, readdirSync } from 'node:fs'
import pty from 'node-pty'

export interface PtySpec {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  cols: number
  rows: number
}

// Open character-device descriptors of this process (ptys among them).
function charDevices(): Set<number> {
  const out = new Set<number>()
  try { for (const f of readdirSync('/dev/fd')) { const fd = Number(f); try { if (fstatSync(fd).isCharacterDevice()) out.add(fd) } catch {} } } catch {}
  return out
}

export function spawnPty(spec: PtySpec): pty.IPty {
  const before = charDevices()
  const p = pty.spawn(spec.command, spec.args, { name: 'xterm-256color', cols: spec.cols, rows: spec.rows, cwd: spec.cwd, env: spec.env })
  // node-pty opens the master twice and only ever closes the copy it uses, so each terminal
  // leaked one pty: a daemon or test run hit macOS's limit of 511 and new terminals failed with
  // posix_spawnp. The spare copy appeared during this synchronous call, so it is certainly ours.
  const used = (p as unknown as { _fd?: number })._fd
  for (const fd of charDevices()) if (!before.has(fd) && fd !== used) { try { closeSync(fd) } catch {} }
  return p
}

// node-pty flushes queued input with fs.write after the call returns. Input still queued when the
// process exits or the terminal is killed would land on a closed pty and log "Unhandled pty write
// error" (EIO/EBADF), so the queue is emptied at that point.
export function dropPendingWrites(p: unknown) {
  const ws = (p as { _writeStream?: { _writeQueue?: unknown[]; dispose?: () => void } })._writeStream
  if (ws?._writeQueue) ws._writeQueue.length = 0
  try { ws?.dispose?.() } catch {}
}
