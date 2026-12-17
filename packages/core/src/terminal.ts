import { basename } from 'node:path'
import { EventEmitter } from 'node:events'
import headless from '@xterm/headless'
import { keyBytes } from './keys.ts'
import { AGENT_COMMANDS } from './adapters.ts'
import type { PtyLike } from './pty-host-client.ts'
import { dropPendingWrites, spawnPty, type PtySpec } from './pty-spawn.ts'

export type TerminalState = 'running' | 'quiet' | 'exited'

export interface TerminalSpec {
  command: string
  args?: string[]
  cwd: string
  env?: Record<string, string>
  cols?: number
  rows?: number
}

export interface Screen {
  text: string
  cursor: { row: number; col: number }
  state: TerminalState
}

// Agents launched from inside another agent session must not inherit its identity.
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^CLAUDE/.test(k) && k !== 'CLAUDE_CONFIG_DIR') continue
    env[k] = v
  }
  // An app started from Finder has no locale, and a shell in the C locale garbles the UTF-8 that agent TUIs draw.
  if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = 'en_US.UTF-8'
  return env
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))


// Where a terminal's PTY lives when it is not a child of this process: `spawn` starts one elsewhere
// (the terminal host), and `snapshot` is the screen of one already running there.
export interface TerminalHosting { spawn: (spec: PtySpec) => PtyLike; snapshot?: string }

// One PTY plus a headless xterm that mirrors exactly what a viewer would see.
export class Terminal extends EventEmitter {
  readonly pty: PtyLike
  readonly hosted: boolean
  readonly ready: Promise<void>   // the snapshot, if any, is on the screen
  readonly screen: headless.Terminal
  exitCode: number | null = null
  typing = 0   // type() calls with their Enter still to come
  // Agent TUIs repaint constantly while idle, so "quiet" means the rendered screen
  // stopped changing, not that the byte stream stopped.
  private lastChangeAt = Date.now()
  private lastSnapshot = ''
  private disposed = false

  constructor(spec: TerminalSpec, hosting?: TerminalHosting) {
    super()
    this.hosted = !!hosting
    const cols = spec.cols ?? 120
    const rows = spec.rows ?? 40
    this.screen = new headless.Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true })
    // Tests must never spend real quota by launching an agent CLI; they run /bin/sh instead.
    // The set comes from the adapter table, so a new CLI is covered the moment it is added.
    // The guard follows the test runner, not the config: vitest started from another folder never
    // loads the root config, so HOLON_FAKE_CLIS is unset there and a real CLI would otherwise launch.
    if ((process.env.HOLON_FAKE_CLIS === '1' || process.env.VITEST || process.env.NODE_ENV === 'test') && AGENT_COMMANDS.has(basename(spec.command)))
      throw new Error('refusing to start a real agent CLI under tests: ' + spec.command)
    this.pty = (hosting?.spawn ?? spawnPty)({
      command: spec.command,
      args: spec.args ?? [],
      cols,
      rows,
      cwd: spec.cwd,
      env: { ...cleanEnv(), ...spec.env, TERM: 'xterm-256color' },
    })
    // The snapshot holds no terminal queries, so replaying it types no replies into the seat.
    this.ready = new Promise(resolve => { if (hosting?.snapshot) this.screen.write(hosting.snapshot, resolve); else resolve() })
    this.pty.onData(data => {
      if (this.disposed) return
      this.screen.write(data, () => this.noteChange())
      this.emit('data', data)
    })
    this.pty.onExit(({ exitCode }) => {
      this.exitCode = exitCode
      dropPendingWrites(this.pty)
      this.emit('exit', exitCode)
    })
    // Answer terminal queries (cursor position, device attributes) the way a real terminal would.
    this.screen.onData(reply => this.write(reply))
  }

  private noteChange() {
    if (this.disposed) return
    const snap = this.readScreen().text
    if (snap !== this.lastSnapshot) {
      this.lastSnapshot = snap
      this.lastChangeAt = Date.now()
    }
  }

  quietForMs(now = Date.now()) {
    return now - this.lastChangeAt
  }

  // Time the machine slept is not time the seat was idle: move the last change forward by it.
  creditSleep(ms: number, now = Date.now()) {
    this.lastChangeAt = Math.min(this.lastChangeAt + ms, now)
  }

  get state(): TerminalState {
    if (this.exitCode !== null) return 'exited'
    return Date.now() - this.lastChangeAt >= 1000 ? 'quiet' : 'running'
  }

  write(data: string) {
    if (this.exitCode !== null || this.disposed) return
    try { this.pty.write(data) } catch {} // the process can exit between the check and the write
  }

  // Long or multi-line text goes in as one bracketed paste when the app asks for that
  // (agent TUIs do); typed raw, it arrives in bursts and the app keeps only part of it.
  // Enter is sent only after the screen settles, so it can't land mid-paste.
  // Calls to one terminal run one after another: a second text is not written until the first has
  // had its Enter, so two submissions can never merge into one input. With `settle`, the slot is
  // held after Enter until the screen has been still for settle.quietMs (a /compact that runs for
  // minutes), so the next text arrives after the work ends.
  private typeTail: Promise<unknown> = Promise.resolve()
  type(text: string, submit = true, settle?: { quietMs: number; timeoutMs: number }): Promise<void> {
    this.typing++
    const run = async () => {
      try {
        const paste = this.screen.modes.bracketedPasteMode && (text.includes('\n') || text.length > 200)
        this.write(paste ? `\x1b[200~${text.replace(/\r?\n/g, '\r')}\x1b[201~` : text)
        if (submit) {
          await sleep(250)
          if (paste) await this.waitQuiet(500, 15_000)
          this.write('\r')
          if (settle) await this.waitQuiet(settle.quietMs, settle.timeoutMs)
        }
      } finally { this.typing-- }
    }
    const next = this.typeTail.then(run)
    this.typeTail = next.catch(() => {})
    return next
  }

  press(key: string) {
    this.write(keyBytes(key, this.screen.modes.applicationCursorKeysMode))
  }

  readScreen(scrollback = 0): Screen {
    const buf = this.screen.buffer.active
    const start = Math.max(0, buf.viewportY - scrollback)
    const end = buf.viewportY + this.screen.rows
    const lines: string[] = []
    for (let i = start; i < end; i++) {
      const line = buf.getLine(i)
      const text = line?.translateToString(true) ?? ''
      // Rows the terminal soft-wrapped are one logical line to whoever is reading.
      if (line?.isWrapped && lines.length) lines[lines.length - 1] += text
      else lines.push(text)
    }
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop()
    return { text: lines.join('\n'), cursor: { row: buf.cursorY, col: buf.cursorX }, state: this.exitCode !== null ? 'exited' : Date.now() - this.lastChangeAt >= 1000 ? 'quiet' : 'running' }
  }

  // Resolves once the screen has been still for quietMs, the process exits, or timeoutMs passes.
  // `stop` ends the wait early with state 'stopped' (checked every 50ms).
  async waitQuiet(quietMs = 3000, timeoutMs = 600_000, stop?: () => boolean): Promise<{ state: TerminalState | 'timeout' | 'stopped' }> {
    const start = Date.now()
    const deadline = start + timeoutMs
    while (true) {
      if (this.exitCode !== null) return { state: 'exited' }
      if (stop?.()) return { state: 'stopped' }
      // Stillness counts from when the wait began, so input sent just before the call
      // has time to show up before the screen is judged quiet.
      if (Date.now() - Math.max(this.lastChangeAt, start) >= quietMs) return { state: 'quiet' }
      if (Date.now() > deadline) return { state: 'timeout' }
      await sleep(50)
    }
  }

  resize(cols: number, rows: number) {
    if (this.disposed) return
    if (this.exitCode === null) try { this.pty.resize(cols, rows) } catch {} // the process can exit between the check and the ioctl
    this.screen.resize(cols, rows)
  }

  // The daemon is going away for a restart: the process keeps running on the host.
  detach() {
    if (this.disposed) return
    this.disposed = true
    this.screen.dispose()
  }

  kill() {
    if (this.disposed) return
    this.disposed = true
    dropPendingWrites(this.pty)
    if (this.exitCode === null) this.pty.kill()
    this.screen.dispose()
  }
}
