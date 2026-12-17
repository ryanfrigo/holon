// The terminal host: one long-lived process per daemon home that owns the seats' PTYs, so a daemon
// restart does not end them. Run as `node pty-host.ts <home>`, started by the daemon (see pty-host-client.ts).
// It keeps a headless xterm per seat rather than a raw ring buffer: a ring that rolled over loses the
// modes set at startup (bracketed paste, alt screen) and can start mid-sequence. The xterm also answers
// a CLI's terminal queries while no daemon is attached.
// This code stays running across ships, until the host next starts. Any change to what crosses the
// socket must bump PTY_HOST_PROTOCOL, and `hello` and `shutdown` must keep their shape forever.
import { execFile } from 'node:child_process'
import { chmodSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import headless from '@xterm/headless'
import serialize from '@xterm/addon-serialize'
import type { IPty } from 'node-pty'
import { dropPendingWrites, spawnPty } from './pty-spawn.ts'
import { PTY_HOST_PROTOCOL, hostPidFile, hostSocket } from './pty-host-client.ts'

const home = process.argv[2]
if (!home) { console.error('usage: pty-host.ts <home>'); process.exit(1) }
// A daemon that never comes back must not leave seats running and spending: they end after this long.
const graceMs = Number(process.env.HOLON_PTY_HOST_GRACE_MS) || 5 * 60_000
const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args)

interface Seat { id: string; gen: string; pty: IPty; screen: headless.Terminal; serializer: serialize.SerializeAddon; attached: boolean; stopped?: Promise<void> }
const seats = new Map<string, Seat>()
let client: net.Socket | null = null
let graceTimer: NodeJS.Timeout | null = null
let exiting = false

const send = (msg: object) => { if (client && !client.destroyed) client.write(JSON.stringify(msg) + '\n') }

// What arrived for an id while its old process was ending; a seat must not run twice at once.
const held = new Map<string, any[]>()

function spawnSeat(id: string, gen: string, spec: Parameters<typeof spawnPty>[0]) {
  let p: IPty
  try { p = spawnPty(spec) } catch (err) {
    log(`could not start ${id}:`, (err as Error).message)
    send({ ev: 'data', id, gen, data: `[holon] could not start ${spec.command}: ${(err as Error).message}\r\n` })
    send({ ev: 'exit', id, gen, code: -1 })
    return
  }
  const screen = new headless.Terminal({ cols: spec.cols, rows: spec.rows, scrollback: 5000, allowProposedApi: true })
  const serializer = new serialize.SerializeAddon()
  screen.loadAddon(serializer)
  const seat: Seat = { id, gen, pty: p, screen, serializer, attached: true }
  seats.set(id, seat)
  // Forwarded once parsed, so a chunk is either in a snapshot or sent after it, never both or neither.
  p.onData(data => screen.write(data, () => { if (seat.attached && seats.get(id) === seat) send({ ev: 'data', id, gen, data }) }))
  // While a daemon is attached its xterm answers queries; with none, this one does.
  screen.onData(reply => { if (!seat.attached) try { p.write(reply) } catch {} })
  p.onExit(({ exitCode }) => {
    dropPendingWrites(p)
    screen.write('', () => {
      // A seat that exits with no daemon attached is simply not listed; the next daemon relaunches it.
      if (seats.get(id) === seat) { seats.delete(id); if (seat.attached) send({ ev: 'exit', id, gen, code: exitCode }) }
      screen.dispose()
      if (!client && !seats.size) void exit('no seats and no daemon')
    })
  })
}

// A real stop ends the whole session: HUP to everything on the seat's tty, including jobs a shell
// put in the background and nohup'd ones, then KILL whatever is left.
function stopSeat(seat: Seat): Promise<void> {
  return seat.stopped ??= new Promise(done => {
    const tty = (seat.pty as unknown as { ptsName?: string }).ptsName?.replace(/^\/dev\//, '')
    execFile('ps', ['-t', tty ?? '?', '-o', 'pid='], (_err, out) => {
      const pids = new Set([seat.pty.pid, ...String(out).split('\n').map(Number).filter(Boolean)])
      const signal = (sig: NodeJS.Signals) => { for (const pid of pids) try { process.kill(pid, sig) } catch {} }
      signal('SIGHUP')
      setTimeout(() => { signal('SIGKILL'); done() }, 1500)
    })
  })
}

async function exit(why: string) {
  if (exiting) return
  exiting = true
  log('exiting:', why)
  await Promise.all([...seats.values()].map(stopSeat))
  rmSync(hostSocket(home!), { force: true })
  rmSync(hostPidFile(home!), { force: true })
  process.exit(0)
}

function handle(sock: net.Socket, msg: any) {
  if (exiting) return void sock.destroy()   // the daemon starts a new host when it sees this
  if (msg.op === 'hello') {
    if (client && client !== sock) client.destroy()
    client = sock
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null }
    for (const seat of seats.values()) seat.attached = false
    return send({ ev: 'hello', v: PTY_HOST_PROTOCOL, pid: process.pid, seats: [...seats.values()].filter(s => !s.stopped).map(s => ({ id: s.id, pid: s.pty.pid })) })
  }
  if (msg.op === 'shutdown') return void exit('asked to shut down')
  if (sock !== client) return
  if (held.has(msg.id)) return void held.get(msg.id)!.push(msg)
  const seat = seats.get(msg.id)
  if (msg.op === 'spawn') {
    if (!seat) return spawnSeat(msg.id, msg.gen, msg.spec)
    held.set(msg.id, [])
    void stopSeat(seat).then(() => {
      if (exiting || sock !== client) return void held.delete(msg.id)
      spawnSeat(msg.id, msg.gen, msg.spec)
      const later = held.get(msg.id)!
      held.delete(msg.id)
      for (const m of later) handle(sock, m)
    })
  }
  else if (msg.op === 'attach') {
    if (!seat || seat.stopped) return send({ ev: 'gone', id: msg.id })
    seat.screen.write('', () => {
      seat.attached = true
      send({ ev: 'snapshot', id: msg.id, gen: seat.gen, data: seat.serializer.serialize(), cols: seat.screen.cols, rows: seat.screen.rows })
    })
  } else if (!seat) return
  else if (msg.op === 'write') { try { seat.pty.write(msg.data) } catch {} }
  else if (msg.op === 'resize') { try { seat.pty.resize(msg.cols, msg.rows); seat.screen.resize(msg.cols, msg.rows) } catch {} }
  else if (msg.op === 'kill') void stopSeat(seat)
}

const server = net.createServer(sock => {
  sock.setEncoding('utf8')
  let buf = ''
  sock.on('data', chunk => {
    buf += chunk
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      try { handle(sock, JSON.parse(line)) } catch (err) { log('bad message:', (err as Error).message) }
    }
  })
  sock.on('error', () => {})
  sock.on('close', () => {
    if (sock !== client) return
    client = null
    for (const seat of seats.values()) seat.attached = false
    if (!seats.size) return void exit('no seats and no daemon')
    graceTimer = setTimeout(() => void exit(`no daemon came back in ${graceMs} ms`), graceMs)
  })
})

// One seat's bad moment must not take every other seat down with this process.
process.on('uncaughtException', err => log('uncaught:', err))
process.on('unhandledRejection', err => log('unhandled:', err))
process.on('SIGHUP', () => {})
process.on('SIGTERM', () => void exit('SIGTERM'))
process.on('SIGINT', () => void exit('SIGINT'))

// The daemon only starts a host after failing to reach one, so the file here is stale. Any caller on
// this socket can type into a seat, so it is owner-only, as the daemon's is.
const socketPath = hostSocket(home)
rmSync(socketPath, { force: true })
const umask = process.umask(0o077)
try {
  server.listen(socketPath, () => {
    chmodSync(socketPath, 0o600)
    writeFileSync(hostPidFile(home), String(process.pid))
    log(`pty host listening on ${socketPath}, protocol ${PTY_HOST_PROTOCOL}`)
    // Nobody connected within the grace period (the daemon that started this died): do not linger.
    graceTimer = setTimeout(() => { if (!client) void exit('no daemon ever connected') }, graceMs)
  })
} finally { process.umask(umask) }
