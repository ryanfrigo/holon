// The daemon's side of the terminal host (pty-host.ts): find or start it, and drive its PTYs.
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, openSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PtySpec } from './pty-spawn.ts'

// Newline-delimited JSON. A host speaking another version is retired, not used.
// gen tells one process under an id from the next, so what the old one left in flight cannot reach the new.
//   daemon → host  hello | shutdown | spawn {id, gen, spec} | attach {id} | write {id, data} | resize {id, cols, rows} | kill {id}
//   host → daemon  hello {v, pid, seats} | data {id, gen, data} | exit {id, gen, code} | snapshot {id, gen, data, cols, rows} | gone {id}
export const PTY_HOST_PROTOCOL = 1
// Every owner ask about a stuck host starts with this, so other code can tell it from the rest.
export const HOST_ASK = 'The terminal host '

// Unix socket paths max out around 104 bytes; a deep home gets a short, stable one in /tmp.
export const hostSocket = (home: string) => {
  const p = join(home, 'pty-host.sock')
  return p.length < 100 ? p : `/tmp/holon-${createHash('sha1').update(home).digest('hex').slice(0, 12)}-pty.sock`
}
export const hostPidFile = (home: string) => join(home, 'pty-host.pid')
export const hostLeftBehind = (home: string) => existsSync(hostPidFile(home)) || existsSync(hostSocket(home))

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

// The pty a Terminal drives: node-pty's, or this stand-in for one on the host.
export interface PtyLike {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
  onData(cb: (data: string) => void): unknown
  onExit(cb: (e: { exitCode: number }) => void): unknown
}

// Output can arrive before the Terminal has subscribed (it is built after the attach reply).
class HostedPty implements PtyLike {
  private dataCb?: (data: string) => void
  private exitCb?: (e: { exitCode: number }) => void
  private held: string[] = []
  private exited?: number
  private host: PtyHost
  private id: string
  readonly gen: string
  constructor(host: PtyHost, id: string, gen: string) { this.host = host; this.id = id; this.gen = gen }
  write(data: string) { this.host.send({ op: 'write', id: this.id, data }) }
  resize(cols: number, rows: number) { this.host.send({ op: 'resize', id: this.id, cols, rows }) }
  kill() { this.host.send({ op: 'kill', id: this.id }) }
  onData(cb: (data: string) => void) { this.dataCb = cb; for (const d of this.held.splice(0)) cb(d) }
  onExit(cb: (e: { exitCode: number }) => void) { this.exitCb = cb; if (this.exited !== undefined) cb({ exitCode: this.exited }) }
  data(data: string) { if (this.dataCb) this.dataCb(data); else this.held.push(data) }
  exit(exitCode: number) { this.exited = exitCode; this.exitCb?.({ exitCode }) }
}

export interface Attached { pty: PtyLike; snapshot: string; cols: number; rows: number }

// A connection to a host that said hello in our protocol. Emits 'lost' if the host goes away
// without the daemon having asked.
export class PtyHost extends EventEmitter {
  private ptys = new Map<string, HostedPty>()
  private attaching = new Map<string, (a: Attached | null) => void>()
  private leaving = false
  // The seats still running when this connection opened, for restore to claim once.
  private found: { id: string; pid: number }[] = []
  // The host's process id, and since when a ping has gone unanswered (0: none has). Any line from the
  // host answers, so a host that talks is not hung.
  pid = 0
  unansweredSince = 0

  private sock: net.Socket
  constructor(sock: net.Socket) { super(); this.sock = sock }

  // Takes over the socket from probe(), which has read the hello.
  start(hello: { pid?: number; seats: { id: string; pid: number }[] }, rest: string) {
    this.found = hello.seats
    this.pid = Number(hello.pid) || 0
    let buf = rest
    const drain = () => {
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        this.receive(JSON.parse(line))
      }
    }
    this.sock.on('data', chunk => { buf += chunk; drain() })
    this.sock.on('close', () => {
      for (const done of this.attaching.values()) done(null)
      this.attaching.clear()
      if (!this.leaving) this.emit('lost')
    })
    drain()
  }

  private receive(msg: any) {
    this.unansweredSince = 0
    const current = this.ptys.get(msg.id)?.gen === msg.gen ? this.ptys.get(msg.id) : undefined
    if (msg.ev === 'data') current?.data(msg.data)
    else if (msg.ev === 'exit') { current?.exit(msg.code); if (current) this.ptys.delete(msg.id) }
    else if (msg.ev === 'gone') { this.attaching.get(msg.id)?.(null); this.attaching.delete(msg.id) }
    else if (msg.ev === 'snapshot') {
      // Past its timeout the seat has been given up on and relaunched: this one is nobody's.
      const done = this.attaching.get(msg.id)
      if (!done) return
      const pty = new HostedPty(this, msg.id, msg.gen)
      this.ptys.set(msg.id, pty)
      done({ pty, snapshot: msg.data, cols: msg.cols, rows: msg.rows })
      this.attaching.delete(msg.id)
    }
  }

  // Asks for a seat no one has, which every host version answers with `gone`: proof the host's loop runs.
  // It needs no new op, so a host started before this code existed still answers it.
  ping(now = Date.now()) {
    this.unansweredSince ||= now
    this.send({ op: 'attach', id: '.ping' })
  }
  // The clock stopped for the host too (a sleep): what was unanswered before says nothing.
  forgetSilence() { this.unansweredSince = 0 }

  takeSeats() { return this.found.splice(0) }

  send(msg: object) { if (!this.sock.destroyed) this.sock.write(JSON.stringify(msg) + '\n') }

  spawn(id: string, spec: PtySpec): PtyLike {
    const gen = randomBytes(4).toString('hex')
    const pty = new HostedPty(this, id, gen)
    this.ptys.set(id, pty)
    this.send({ op: 'spawn', id, gen, spec })
    return pty
  }

  // The seat's screen as it is now, then its live output. null if it cannot be had; relaunch instead.
  attach(id: string): Promise<Attached | null> {
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.attaching.delete(id); resolve(null) }, 10_000)
      this.attaching.set(id, a => { clearTimeout(timer); resolve(a) })
      this.send({ op: 'attach', id })
    })
  }

  kill(id: string) { this.ptys.delete(id); this.send({ op: 'kill', id }) }

  // A restart: leave the seats running for the next daemon.
  detach() { this.leaving = true; this.sock.destroy() }

  // A real stop: every seat ends and the host exits. Bounded, so a stuck host cannot hold a daemon up.
  shutdown(): Promise<void> {
    this.leaving = true
    return new Promise(resolve => {
      if (this.sock.destroyed) return resolve()
      const timer = setTimeout(() => { this.sock.destroy(); resolve() }, 5000)
      this.sock.once('close', () => { clearTimeout(timer); resolve() })
      this.send({ op: 'shutdown' })
    })
  }
}

// null: nothing listening. 'unusable': something is, but it is another version or does not answer.
function probe(home: string): Promise<PtyHost | 'unusable' | null> {
  return new Promise(resolve => {
    const sock = net.createConnection(hostSocket(home))
    sock.setEncoding('utf8')
    let buf = ''
    const timer = setTimeout(() => { sock.removeAllListeners(); sock.on('error', () => {}); sock.destroy(); resolve('unusable') }, 3000)
    const reading = (chunk: string) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      clearTimeout(timer)
      sock.off('data', reading)
      let hello: any = null
      try { hello = JSON.parse(buf.slice(0, nl)) } catch {}
      if (hello?.ev !== 'hello' || hello.v !== PTY_HOST_PROTOCOL) { sock.destroy(); return resolve('unusable') }
      sock.removeAllListeners('error')
      sock.on('error', () => {})
      const host = new PtyHost(sock)
      host.start(hello, buf.slice(nl + 1))
      resolve(host)
    }
    sock.on('connect', () => sock.write(JSON.stringify({ op: 'hello', v: PTY_HOST_PROTOCOL }) + '\n'))
    sock.on('data', reading)
    sock.on('error', () => { clearTimeout(timer); resolve(null) })
    sock.on('close', () => { clearTimeout(timer); resolve(null) })
  })
}

// Ends a host this daemon will not use, and with it any seats it still holds: leaving them running
// beside their relaunched selves would give one Claude session two processes.
export async function retirePtyHost(home: string) {
  const asked = await new Promise<boolean>(resolve => {
    const sock = net.createConnection(hostSocket(home))
    const timer = setTimeout(() => { sock.destroy(); resolve(true) }, 5000)
    sock.on('connect', () => sock.write(JSON.stringify({ op: 'shutdown' }) + '\n'))
    sock.on('close', () => { clearTimeout(timer); resolve(true) })
    sock.on('error', () => { clearTimeout(timer); resolve(false) })
  })
  const file = hostPidFile(home)
  const pid = existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) : 0
  // The pid file can outlive the host and the number can be reused: check before signalling.
  const ours = () => { try { return !!pid && alive(pid) && execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).includes('pty-host') } catch { return false } }
  if (asked) for (let i = 0; i < 20 && ours(); i++) await sleep(100)
  if (ours()) {
    try { process.kill(pid, 'SIGTERM') } catch {}
    for (let i = 0; i < 20 && ours(); i++) await sleep(100)
    if (ours()) try { process.kill(pid, 'SIGKILL') } catch {}
  }
  rmSync(hostSocket(home), { force: true })
  rmSync(file, { force: true })
}

// Reaches this home's host, starting one if there is none. null: no host could be had, and the caller
// runs its terminals the way it would with the feature off.
export async function openPtyHost(home: string): Promise<PtyHost | null> {
  const found = await probe(home)
  if (found instanceof PtyHost) return found
  await retirePtyHost(home)
  const log = openSync(join(home, 'pty-host.log'), 'a')
  const entry = fileURLToPath(new URL('./pty-host.ts', import.meta.url))
  spawn(process.execPath, [entry, home], { detached: true, stdio: ['ignore', log, log], cwd: home }).unref()
  for (let i = 0; i < 50; i++) {
    await sleep(100)
    const host = await probe(home)
    if (host instanceof PtyHost) return host
  }
  return null
}
