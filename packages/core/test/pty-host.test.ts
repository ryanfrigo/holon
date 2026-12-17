import { afterEach, describe, expect, it } from 'vitest'
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { HolonClient } from '../src/client.ts'
import { MCP_ENTRY } from '../src/paths.ts'
import { Holon } from '../src/holon.ts'
import { HOST_ASK, openPtyHost, hostPidFile, hostSocket, PTY_HOST_PROTOCOL, retirePtyHost } from '../src/pty-host-client.ts'
import { stopForRestart } from '../src/ship.ts'
import { Terminal } from '../src/terminal.ts'

const DAEMON = fileURLToPath(new URL('../src/daemon.ts', import.meta.url))
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
// A killed process lingers as a zombie while its parent reaps it; ps says Z for that.
const running = (pid: number) => { try { return !/Z/.test(execFileSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' })) } catch { return false } }

async function until<T>(what: string, check: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let got: T | undefined
    try { got = await check() } catch {}
    if (got) return got
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}

interface Rig { home: string; sock: string; c: HolonClient; daemon: ChildProcess }
const homes: string[] = []
const clients: HolonClient[] = []
const mcps: Client[] = []

// Under env -i, so a test daemon can never see the HOLON_HOME or HOLON_SOCKET of a live org.
function startDaemon(home: string, grace = 60_000, extra: string[] = []) {
  const sock = join(home, 'holon.sock')
  return spawn('env', ['-i', ...extra, `HOME=${home}`, 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', 'LANG=en_US.UTF-8', 'HOLON_FAKE_CLIS=1', `HOLON_HOME=${home}`, `HOLON_SOCKET=${sock}`, `HOLON_PTY_HOST_GRACE_MS=${grace}`, process.execPath, DAEMON], { stdio: 'ignore', detached: true })
}

async function connect(sock: string) {
  const c = await until('the daemon socket', async () => { const c = await HolonClient.connect(sock); await c.call('paused'); return c })
  clients.push(c)
  return c
}

async function rig(settings: Record<string, unknown> = { ptyHost: true }, grace?: number, extra: string[] = []): Promise<Rig> {
  const home = mkdtempSync(join(tmpdir(), 'hph-'))
  homes.push(home)
  writeFileSync(join(home, 'settings.json'), JSON.stringify(settings))
  const daemon = startDaemon(home, grace, extra)
  return { home, sock: join(home, 'holon.sock'), c: await connect(join(home, 'holon.sock')), daemon }
}

// A real restart as ship-self does it, then the daemon back up.
async function restart(r: Rig, grace?: number) {
  const pid = Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8'))
  const before = restores(r.home).length
  await stopForRestart(r.sock, pid)
  expect(running(pid)).toBe(false)
  r.daemon = startDaemon(r.home, grace)
  r.c = await connect(r.sock)
  await restored(r.home, before)
}

const restores = (home: string) => existsSync(join(home, 'actions.jsonl')) ? readFileSync(join(home, 'actions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(a => a.action === 'restore') : []
const lastRestore = (home: string) => restores(home).at(-1)
const restored = (home: string, before = 0) => until('the restore to finish', () => restores(home).length > before)
const hostPid = (home: string) => Number(readFileSync(hostPidFile(home), 'utf8'))
const screen = async (r: Rig, id: string) => (await r.c.call('read_screen', { id })).text as string

// A seat on a fake CLI: under HOLON_FAKE_CLIS every agent seat is a plain /bin/sh.
async function seat(r: Rig, label = 'Seat', extra: Record<string, unknown> = {}) {
  const { id } = await r.c.call('create', { label, cli: 'claude', cwd: r.home, lead: true, ...extra })
  await until('a prompt', async () => (await screen(r, id)).length > 0)
  await r.c.call('type', { id, text: 'echo PID=$$' })
  const pid = Number((await until('its pid', async () => (await screen(r, id)).match(/^PID=(\d+)$/m)))[1])
  return { id, pid }
}

afterEach(async () => {
  for (const m of mcps.splice(0)) await m.close().catch(() => {})
  for (const c of clients.splice(0)) c.close()
  for (const home of homes.splice(0)) {
    const pidFile = join(home, 'daemon.pid')
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0
    if (pid && alive(pid)) { process.kill(pid, 'SIGTERM'); await until('the daemon to stop', () => !alive(pid)).catch(() => {}) }
    await retirePtyHost(home)
    rmSync(home, { recursive: true, force: true })
  }
})

describe('a daemon restart with the terminal host on', () => {
  it('keeps the seat, its background command and its screen, and reattaches with no resume message', async () => {
    const r = await rig()
    const { id, pid } = await seat(r)
    const host = hostPid(r.home)
    await r.c.call('type', { id, text: 'echo KEEP-THIS-LINE' })
    await until('the marker', async () => /^KEEP-THIS-LINE$/m.test(await screen(r, id)))
    // Runs across the whole restart: finishes only well after the old daemon is gone.
    await r.c.call('type', { id, text: '(sleep 6; echo finished > bg-done.txt; echo OUTPUT-WHILE-DOWN) &' })
    await sleep(500)
    expect(existsSync(join(r.home, 'bg-done.txt'))).toBe(false)

    await restart(r)

    expect(hostPid(r.home)).toBe(host)
    expect(running(pid)).toBe(true)
    expect((await r.c.call('list')).map((n: { id: string }) => n.id)).toEqual([id])
    expect(lastRestore(r.home).args.reattached).toBe(1)
    await until('the background command to finish', () => existsSync(join(r.home, 'bg-done.txt')))
    await until('its output on the screen', async () => /(?<!echo )OUTPUT-WHILE-DOWN/.test(await screen(r, id)))
    const text = await screen(r, id)
    expect(text).toMatch(/^KEEP-THIS-LINE$/m)
    expect(text).toMatch(new RegExp(`^PID=${pid}$`, 'm'))
    expect(text).not.toContain('[holon]')

    await r.c.call('type', { id, text: 'echo STILL=$$' })
    await until('type to work on the same process', async () => new RegExp(`^STILL=${pid}$`, 'm').test(await screen(r, id)))
    // A second restart takes the same path as the first.
    await restart(r)
    expect(running(pid)).toBe(true)
    expect(lastRestore(r.home).args.reattached).toBe(1)
    expect(await screen(r, id)).toMatch(new RegExp(`^STILL=${pid}$`, 'm'))
  }, 90_000)

  it('reattaches after a daemon crash too: nothing asked for a restart, but the next daemon finds the seat', async () => {
    const r = await rig()
    const { id, pid } = await seat(r)
    const daemon = Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8'))
    process.kill(daemon, 'SIGKILL')
    await until('the daemon to die', () => !running(daemon))
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    await restored(r.home)
    expect(lastRestore(r.home).args.reattached).toBe(1)
    expect(running(pid)).toBe(true)
    expect(await screen(r, id)).not.toContain('[holon]')
  }, 60_000)

  it('still delivers the Enter of a type that a restart lands in the middle of', async () => {
    const r = await rig()
    const { id } = await seat(r)
    void r.c.call('type', { id, text: 'echo TYPED-$((40+2))' }).catch(() => {})
    await sleep(30)   // the text is in, the Enter is 250 ms away, and the restart arrives first
    await restart(r)
    await until('the command to have run', async () => /^TYPED-42$/m.test(await screen(r, id)))
  }, 60_000)

  it('keeps output written while no daemon is attached', async () => {
    const r = await rig()
    const { id } = await seat(r)
    // Started before the old daemon goes; prints only once it is certainly down.
    await r.c.call('type', { id, text: `(while [ ! -e go ]; do sleep 0.1; done; echo GAP-OUTPUT) &` })
    await sleep(300)
    const pid = Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8'))
    await stopForRestart(r.sock, pid)
    writeFileSync(join(r.home, 'go'), '')
    await sleep(500)
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    await until('the gap output', async () => /(?<!echo )GAP-OUTPUT/.test(await screen(r, id)))
  }, 60_000)

  it("keeps a seat's MCP server working: a wait in flight survives, and later calls reconnect", async () => {
    const r = await rig()
    const lead = await seat(r, 'Lead')
    const report = await seat(r, 'Report', { parentId: lead.id, lead: false })
    // Ends on a file, not on C-c: bash drops a C-c that lands while `date` runs (about 1 in 10), the loop
    // then never stops and the wait below never sees a quiet screen.
    await r.c.call('type', { id: report.id, text: 'while [ ! -e stop-loop ]; do date; sleep 0.2; done' })
    const mcp = new Client({ name: 'test', version: '0' })
    mcps.push(mcp)
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_ENTRY], env: { PATH: process.env.PATH!, HOLON_TERMINAL_ID: lead.id, HOLON_SOCKET: r.sock } }))
    const reports = async () => JSON.parse(((await mcp.callTool({ name: 'list_reports', arguments: {} })).content as { text: string }[])[0].text)
    expect((await reports()).map((n: { id: string }) => n.id)).toEqual([report.id])

    // The report's screen keeps changing, so this wait is still blocked when the daemon goes.
    const waiting = mcp.callTool({ name: 'wait', arguments: { id: report.id, quietMs: 1000 } }, undefined, { timeout: 60_000 })
    await sleep(500)
    const pid = Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8'))
    await stopForRestart(r.sock, pid)
    // Called with the socket down: it waits for the new daemon instead of failing.
    const during = reports()
    await sleep(500)
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    expect((await during).map((n: { id: string }) => n.id)).toEqual([report.id])
    writeFileSync(join(r.home, 'stop-loop'), '')
    const done = await waiting
    expect(done.isError).toBeFalsy()
    expect(running(report.pid)).toBe(true)
  }, 90_000)

  it('does not count a hosted seat as a command a restart would kill', async () => {
    const r = await rig()
    const { id } = await seat(r)
    await r.c.call('type', { id, text: 'while :; do date; sleep 0.2; done' })
    await sleep(1000)
    expect(await r.c.call('busy_seats')).toEqual([])
  }, 30_000)
})

describe('falling back to a relaunch', () => {
  it('relaunches and resumes when the host died with the daemon down, on a fresh host', async () => {
    const r = await rig()
    const { id, pid } = await seat(r)
    const host = hostPid(r.home)
    await stopForRestart(r.sock, Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8')))
    process.kill(host, 'SIGKILL')
    await until('the host to die', () => !running(host))
    await until('the seat to die with it', () => !running(pid))
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    await until('the resume message', async () => (await screen(r, id)).includes('session was resumed'))
    await restored(r.home)
    expect(lastRestore(r.home).args.reattached).toBeUndefined()
    await r.c.call('press', { id, key: 'C-c' })
    await r.c.call('type', { id, text: 'echo NEW=$$' })
    const fresh = Number((await until('its new pid', async () => (await screen(r, id)).match(/^NEW=(\d+)$/m)))[1])
    expect(fresh).not.toBe(pid)
    expect(hostPid(r.home)).not.toBe(host)
    expect(running(hostPid(r.home))).toBe(true)
  }, 60_000)

  it('retires a host of another protocol version, then relaunches', async () => {
    const r = await rig()
    const { id, pid } = await seat(r)
    const host = hostPid(r.home)
    // Real stop of the real host, so only the old-version stand-in below answers on its socket.
    await stopForRestart(r.sock, Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8')))
    process.kill(host, 'SIGTERM')
    await until('the host to go', () => !running(host))
    const asked: string[] = []
    const old = net.createServer(sock => sock.on('data', chunk => {
      for (const line of String(chunk).trim().split('\n')) {
        const { op } = JSON.parse(line)
        asked.push(op)
        if (op === 'hello') sock.write(JSON.stringify({ ev: 'hello', v: PTY_HOST_PROTOCOL + 1, pid: 1, seats: [{ id, pid: 1 }] }) + '\n')
        if (op === 'shutdown') sock.destroy()
      }
    }))
    await new Promise<void>(resolve => old.listen(hostSocket(r.home), resolve))
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    await until('the resume message', async () => (await screen(r, id)).includes('session was resumed'))
    expect(asked).toEqual(expect.arrayContaining(['hello', 'shutdown']))
    await restored(r.home)
    expect(lastRestore(r.home).args.reattached).toBeUndefined()
    expect(running(pid)).toBe(false)
    old.close()
  }, 60_000)

  it('retires a host that accepts connections but never answers, then relaunches', async () => {
    const r = await rig()
    const { id } = await seat(r)
    const host = hostPid(r.home)
    await stopForRestart(r.sock, Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8')))
    process.kill(host, 'SIGSTOP')
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    await until('the resume message', async () => (await screen(r, id)).includes('session was resumed'), 40_000)
    expect(running(host)).toBe(false)
    expect(hostPid(r.home)).not.toBe(host)
  }, 90_000)

  it('tells only the seats that really restarted when the host dies under a running daemon', async () => {
    const r = await rig({})
    const local = await seat(r, 'Local')
    await r.c.call('set_settings', { settings: { ptyHost: true } })
    await until('the host', () => existsSync(hostPidFile(r.home)) && existsSync(hostSocket(r.home)))
    await sleep(300)
    const hosted = await seat(r, 'Hosted')
    process.kill(hostPid(r.home), 'SIGKILL')
    await until('the resume message', async () => (await screen(r, hosted.id).catch(() => '')).includes('The terminal host died'))
    await sleep(500)
    expect(running(local.pid)).toBe(true)
    expect(await screen(r, local.id)).not.toContain('[holon]')
  }, 60_000)

  it('relaunches when the host dies under a running daemon', async () => {
    const r = await rig()
    const { id, pid } = await seat(r)
    process.kill(hostPid(r.home), 'SIGKILL')
    await until('the resume message', async () => (await screen(r, id).catch(() => '')).includes('The terminal host died'))
    expect(running(pid)).toBe(false)
    expect((await r.c.call('list')).map((n: { id: string }) => n.id)).toEqual([id])
    expect(running(hostPid(r.home))).toBe(true)
  }, 60_000)

  it('relaunches a seat that exited while no daemon was attached', async () => {
    const r = await rig()
    const { id, pid } = await seat(r)
    await r.c.call('type', { id, text: '(while [ ! -e go ]; do sleep 0.1; done; kill -9 $$) &' })
    await sleep(300)
    await stopForRestart(r.sock, Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8')))
    writeFileSync(join(r.home, 'go'), '')
    await until('the seat to exit', () => !running(pid))
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    await until('the resume message', async () => (await screen(r, id)).includes('session was resumed'))
  }, 60_000)
})

describe('a real stop', () => {
  // Backgrounded, one of them nohup'd: neither may outlive the seat.
  async function withBackground(r: Rig, id: string) {
    await r.c.call('type', { id, text: 'sleep 300 & echo $! > bg1.pid; nohup sleep 300 >/dev/null 2>&1 & echo $! > bg2.pid' })
    await until('the background pids', () => existsSync(join(r.home, 'bg1.pid')) && existsSync(join(r.home, 'bg2.pid')))
    await sleep(200)
    const pids = ['bg1.pid', 'bg2.pid'].map(f => Number(readFileSync(join(r.home, f), 'utf8')))
    for (const p of pids) expect(running(p)).toBe(true)
    return pids
  }

  it('SIGTERM ends the seat, its background commands and the host', async () => {
    const r = await rig()
    const { id, pid } = await seat(r)
    const bg = await withBackground(r, id)
    const host = hostPid(r.home)
    const daemon = Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8'))
    process.kill(daemon, 'SIGTERM')
    await until('everything to stop', () => ![daemon, host, pid, ...bg].some(running))
    expect(existsSync(hostSocket(r.home))).toBe(false)
    expect(existsSync(hostPidFile(r.home))).toBe(false)
    // Stopped is not forgotten: the next start brings the seat back, as it does with the host off.
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    await until('the resume message', async () => (await screen(r, id)).includes('session was resumed'))
  }, 60_000)

  it('keeps every seat on disk when local and hosted seats stop together', async () => {
    const r = await rig({})
    const local = await seat(r, 'Local')
    await r.c.call('set_settings', { settings: { ptyHost: true } })
    await until('the host', () => existsSync(hostPidFile(r.home)) && existsSync(hostSocket(r.home)))
    await sleep(300)
    const hosted = await seat(r, 'Hosted')
    const daemon = Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8'))
    process.kill(daemon, 'SIGTERM')
    await until('everything to stop', () => !running(daemon) && !running(hosted.pid) && !running(local.pid))
    const saved = JSON.parse(readFileSync(join(r.home, 'org.json'), 'utf8')).map((n: { id: string }) => n.id)
    expect(saved.sort()).toEqual([local.id, hosted.id].sort())
  }, 30_000)

  it('ends a hung host and its seats on a real stop', async () => {
    const r = await rig()
    const { pid } = await seat(r)
    const host = hostPid(r.home)
    const daemon = Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8'))
    process.kill(host, 'SIGSTOP')
    process.kill(daemon, 'SIGTERM')
    await until('everything to stop', () => ![daemon, host, pid].some(running), 40_000)
    expect(existsSync(hostPidFile(r.home))).toBe(false)
  }, 60_000)

  it('kill_report ends that seat and its background commands, and leaves the rest', async () => {
    const r = await rig()
    const lead = await seat(r, 'Lead')
    const report = await seat(r, 'Report', { parentId: lead.id, lead: false })
    const bg = await withBackground(r, report.id)
    await r.c.call('kill_report', { id: report.id, reason: 'done' })
    await until('the report to stop', () => ![report.pid, ...bg].some(running))
    expect(running(lead.pid)).toBe(true)
    expect((await r.c.call('list')).map((n: { id: string }) => n.id)).toEqual([lead.id])
  }, 30_000)

  it('pause ends the seats and the host, and a restart while paused brings nothing back', async () => {
    const r = await rig()
    const { id, pid } = await seat(r)
    const bg = await withBackground(r, id)
    const host = hostPid(r.home)
    await r.c.call('pause', { reason: 'test' })
    await until('everything to stop', () => ![host, pid, ...bg].some(running))
    const daemon = Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8'))
    await stopForRestart(r.sock, daemon)
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    expect(await r.c.call('list')).toEqual([])
    // The daemon answers before the empty host it retires has gone.
    await until('the idle host to go', () => !existsSync(hostPidFile(r.home)))
    // And resume brings it back on a new host.
    await r.c.call('resume')
    await until('the seat back', async () => (await screen(r, id)).includes('session was resumed'))
    expect(running(hostPid(r.home))).toBe(true)
  }, 60_000)

  it('a daemon that dies and never returns does not leave seats or a host behind', async () => {
    const r = await rig({ ptyHost: true }, 1500)
    const { pid } = await seat(r)
    const host = hostPid(r.home)
    process.kill(Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8')), 'SIGKILL')
    await sleep(500)
    expect(running(pid)).toBe(true)
    await until('the grace period to end them', () => !running(pid) && !running(host))
    expect(existsSync(hostPidFile(r.home))).toBe(false)
  }, 30_000)

  it('a restart after the setting was turned off ends the host and relaunches', async () => {
    const r = await rig()
    const { id, pid } = await seat(r)
    const host = hostPid(r.home)
    await r.c.call('set_settings', { settings: { ptyHost: false } })
    await restart(r)
    await until('the old seat and host to go', () => !running(pid) && !running(host))
    expect(existsSync(hostPidFile(r.home))).toBe(false)
    await until('the resume message', async () => (await screen(r, id)).includes('session was resumed'))
  }, 60_000)
})

describe('asks from closed seats', () => {
  const ask = (id: string, from: string, to: string | null) => ({ id, from, to, message: id, status: 'open', ts: new Date().toISOString() })
  // One from a seat that is gone, one from the seat that lives, and one to the owner, which always stays.
  const seedAsks = (home: string, live: string) => writeFileSync(join(home, 'escalations.json'), JSON.stringify([ask('orphan', 'gone', live), ask('live', live, 'lead'), ask('owner', 'gone', null)]))
  const status = (home: string) => Object.fromEntries((JSON.parse(readFileSync(join(home, 'escalations.json'), 'utf8')) as { id: string; status: string }[]).map(e => [e.id, e.status]))
  const closed = { orphan: 'answered', live: 'open', owner: 'open' }
  const stopDaemon = (r: Rig) => stopForRestart(r.sock, Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8')))

  it('close when a restart reattaches every seat', async () => {
    const r = await rig()
    const { id, pid } = await seat(r)
    await stopDaemon(r)
    seedAsks(r.home, id)
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    await until('the orphan to close', () => status(r.home).orphan === 'answered')
    expect(status(r.home)).toEqual(closed)
    expect(running(pid)).toBe(true)
    expect(lastRestore(r.home).args.reattached).toBe(1)
  }, 60_000)

  it('close when the host dies under a running daemon and the seats relaunch', async () => {
    const r = await rig()
    const { id, pid } = await seat(r)
    seedAsks(r.home, id)
    process.kill(hostPid(r.home), 'SIGKILL')
    await until('the orphan to close', () => status(r.home).orphan === 'answered', 40_000)
    expect(status(r.home)).toEqual(closed)
    expect(running(pid)).toBe(false)
  }, 60_000)

  it('stay open while paused, when no seat is back to say otherwise, and close on resume', async () => {
    const r = await rig()
    const { id } = await seat(r)
    await r.c.call('pause', { reason: 'test' })
    await stopDaemon(r)
    seedAsks(r.home, id)
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    await until('the paused restore', () => readFileSync(join(r.home, 'actions.jsonl'), 'utf8').split('\n').filter(l => l.includes('restore_paused')).length > 0)
    expect(status(r.home)).toEqual({ orphan: 'open', live: 'open', owner: 'open' })
    await r.c.call('resume')
    await until('the orphan to close', () => status(r.home).orphan === 'answered', 40_000)
    expect(status(r.home)).toEqual(closed)
  }, 90_000)
})

describe('with the setting off (the default)', () => {
  it('runs no host, and a restart relaunches and resumes as before', async () => {
    const r = await rig({})
    const { id, pid } = await seat(r)
    expect(existsSync(hostPidFile(r.home))).toBe(false)
    expect(existsSync(hostSocket(r.home))).toBe(false)
    expect(execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8' })).not.toContain(`pty-host.ts ${r.home}`)
    await restart(r)
    expect(running(pid)).toBe(false)
    await until('the resume message', async () => (await screen(r, id)).includes('session was resumed'))
    expect(lastRestore(r.home).args.reattached).toBeUndefined()
    expect(existsSync(hostPidFile(r.home))).toBe(false)
  }, 60_000)

  it('retires a host left over from when it was on', async () => {
    const r = await rig()
    const { pid } = await seat(r)
    const host = hostPid(r.home)
    const daemon = Number(readFileSync(join(r.home, 'daemon.pid'), 'utf8'))
    await stopForRestart(r.sock, daemon)
    writeFileSync(join(r.home, 'settings.json'), JSON.stringify({ ptyHost: false }))
    r.daemon = startDaemon(r.home)
    r.c = await connect(r.sock)
    await until('the host and old seat to go', () => !running(host) && !running(pid))
  }, 60_000)
})

describe('what a snapshot carries', () => {
  const home = () => { const h = mkdtempSync(join(tmpdir(), 'hph-')); homes.push(h); return h }
  const spec = (cwd: string) => ({ command: '/bin/sh', cwd, env: { PS1: '$ ' } })

  it('keeps terminal modes, so a long type still goes in as a paste after reattach', async () => {
    const h = home()
    const first = (await openPtyHost(h))!
    const t = new Terminal(spec(h), { spawn: s => first.spawn('s', s) })
    t.write(`printf '\\033[?2004h'; printf 'MODE-SET\\n'\r`)
    await until('the mode to be set', () => t.screen.modes.bracketedPasteMode)
    t.detach()
    first.detach()
    await sleep(200)
    const second = (await openPtyHost(h))!
    expect(second.takeSeats().map(s => s.id)).toEqual(['s'])
    const a = (await second.attach('s'))!
    const again = new Terminal({ ...spec(h), cols: a.cols, rows: a.rows }, { spawn: () => a.pty, snapshot: a.snapshot })
    await again.ready
    expect(again.screen.modes.bracketedPasteMode).toBe(true)
    expect(again.readScreen().text).toMatch(/^MODE-SET$/m)
    again.kill()
    await second.shutdown()
  }, 30_000)

  it("answers a CLI's terminal query while no daemon is attached", async () => {
    const h = home()
    const first = (await openPtyHost(h))!
    const t = new Terminal(spec(h), { spawn: s => first.spawn('s', s) })
    await sleep(300)
    // Asks for the cursor position once the daemon has gone, and records the reply.
    t.write(`(while [ ! -e go ]; do sleep 0.1; done; printf '\\033[6n'; IFS= read -r -s -d R reply; echo "$reply" | tr -d '\\033' > reply.txt) \r`)
    await sleep(500)
    t.detach()
    first.detach()
    await sleep(200)
    writeFileSync(join(h, 'go'), '')
    await until('the reply', () => existsSync(join(h, 'reply.txt')) && readFileSync(join(h, 'reply.txt'), 'utf8').includes('['))
    await retirePtyHost(h)
  }, 30_000)

  it('ends the old process before starting its replacement under the same id', async () => {
    const h = home()
    const host = (await openPtyHost(h))!
    const first = new Terminal({ ...spec(h), env: { PS1: '$ ' } }, { spawn: s => host.spawn('s', s) })
    first.write('echo $$ > old.pid\r')
    await until('the first seat', () => existsSync(join(h, 'old.pid')) && readFileSync(join(h, 'old.pid'), 'utf8').trim())
    const old = readFileSync(join(h, 'old.pid'), 'utf8').trim()
    first.removeAllListeners('exit')
    first.detach()
    // Reports whether the old process was still there the moment this one began.
    const script = `kill -0 ${old} 2>/dev/null && echo OVERLAP > verdict.txt || echo CLEAN > verdict.txt; exec sleep 30`
    const second = new Terminal({ command: '/bin/sh', args: ['-c', script], cwd: h }, { spawn: s => host.spawn('s', s) })
    await until('the verdict', () => existsSync(join(h, 'verdict.txt')))
    expect(readFileSync(join(h, 'verdict.txt'), 'utf8').trim()).toBe('CLEAN')
    second.kill()
    await host.shutdown()
  }, 30_000)

  it('ignores events a replaced seat left in flight, and a snapshot nobody is waiting for', async () => {
    const h = home()
    const spawns: { gen: string }[] = []
    let conn: net.Socket | undefined
    const fake = net.createServer(sock => { conn = sock; sock.on('data', chunk => {
      for (const line of String(chunk).trim().split('\n')) {
        const msg = JSON.parse(line)
        if (msg.op === 'hello') sock.write(JSON.stringify({ ev: 'hello', v: PTY_HOST_PROTOCOL, pid: 1, seats: [] }) + '\n')
        if (msg.op === 'spawn') spawns.push(msg)
      }
    }) })
    await new Promise<void>(resolve => fake.listen(hostSocket(h), resolve))
    const host = (await openPtyHost(h))!
    const pty = host.spawn('s', { command: '/bin/sh', args: [], cwd: h, env: {}, cols: 80, rows: 24 })
    const seen: string[] = []
    let exited = false
    pty.onData(d => seen.push(d))
    pty.onExit(() => { exited = true })
    await until('the spawn', () => spawns.length === 1)
    const say = (m: object) => conn!.write(JSON.stringify(m) + '\n')
    say({ ev: 'exit', id: 's', gen: 'older', code: 1 })
    say({ ev: 'data', id: 's', gen: 'older', data: 'stale' })
    say({ ev: 'snapshot', id: 's', gen: 'older', data: 'late', cols: 80, rows: 24 })
    say({ ev: 'data', id: 's', gen: spawns[0].gen, data: 'live' })
    await until('the live output', () => seen.length > 0)
    expect(seen).toEqual(['live'])
    expect(exited).toBe(false)
    host.detach()
    fake.close()
    conn!.destroy()
  }, 30_000)

  it('still refuses a real agent CLI on the host', () => {
    expect(() => new Terminal({ command: 'claude', cwd: process.cwd() }, { spawn: () => { throw new Error('spawned') } })).toThrow(/refusing/)
  })
})

describe('a terminal host that stops answering while its process lives', () => {
  const home = () => { const h = mkdtempSync(join(tmpdir(), 'hph-')); homes.push(h); return h }
  const actions = (home: string, name: string) => readFileSync(join(home, 'actions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(a => a.action === name)
  const hostAsks = (home: string) => actions(home, 'escalate').filter(a => /terminal host/.test(a.args.message))

  it('is noticed, logged and told to the owner once, left alive, and cleared when it answers again', async () => {
    const r = await rig({ ptyHost: true }, undefined, ['HOLON_PTY_HOST_STALL_MS=3000', 'HOLON_PTY_HOST_TICK_MS=1000'])
    const { id, pid } = await seat(r)
    const host = hostPid(r.home)
    process.kill(host, 'SIGSTOP')
    try {
      await until('the unresponsive host to be logged', () => actions(r.home, 'pty_host_unresponsive').length > 0, 40_000)
      await sleep(25_000)   // two more checks, which must not repeat it
      expect(actions(r.home, 'pty_host_unresponsive')).toHaveLength(1)
      expect(actions(r.home, 'pty_host_unresponsive')[0].args).toMatchObject({ pid: host, seats: 1, stopped: true })
      expect(hostAsks(r.home)).toHaveLength(1)
      expect(hostAsks(r.home)[0].args.message).toContain(`kill -CONT ${host}`)
      // Not killed, and not relaunched: its seat may be healthy.
      expect(running(host)).toBe(true)
      expect(running(pid)).toBe(true)
      expect(actions(r.home, 'pty_host_lost')).toHaveLength(0)
    } finally { process.kill(host, 'SIGCONT') }
    await until('the host to be logged as answering again', () => actions(r.home, 'pty_host_responsive').length > 0, 40_000)
    const esc = (await r.c.call('escalations')) as { message: string; status: string }[]
    expect(esc.filter(e => /terminal host/.test(e.message)).map(e => e.status)).toEqual(['answered'])
    expect(hostPid(r.home)).toBe(host)
    await r.c.call('type', { id, text: 'echo STILL=$$' })
    await until('the same seat to work', async () => new RegExp(`^STILL=${pid}$`, 'm').test(await screen(r, id)))
  }, 150_000)

  it('raises no alarm while the machine is in a dark wake or after a sleep gap', async () => {
    const h = home()
    writeFileSync(join(h, 'settings.json'), JSON.stringify({ ptyHost: true }))
    process.env.HOLON_FAKE_CLIS = '1'
    process.env.HOLON_PTY_HOST_STALL_MS = '3000'
    const holon = new Holon({ home: h, socketPath: join(h, 'holon.sock'), mcpEntry: '/dev/null' })
    try {
      await holon.restore()
      const host = hostPid(h)
      const at = (name: string) => (existsSync(join(h, 'actions.jsonl')) ? readFileSync(join(h, 'actions.jsonl'), 'utf8') : '').split('\n').filter(l => l.includes(`"${name}"`)).length
      process.kill(host, 'SIGSTOP')
      try {
        const now = Date.now()
        // A dark wake: the real check is `pmset`; here it answers yes.
        holon.darkWake = async () => true
        await holon.checkHost(now + 20_000)
        await holon.checkHost(now + 40_000)
        expect(at('pty_host_unresponsive')).toBe(0)
        // Awake again, but the timer had not run for longer than any sleep gap: still the machine's silence, not the host's.
        holon.darkWake = async () => false
        await holon.checkHost(now + 400_000)
        expect(at('pty_host_unresponsive')).toBe(0)
        // And a real stall, with the clock running, is caught.
        await holon.checkHost(now + 410_000)
        await holon.checkHost(now + 420_000)
        expect(at('pty_host_unresponsive')).toBe(1)
      } finally { process.kill(host, 'SIGCONT') }
    } finally {
      await holon.shutdown()
      delete process.env.HOLON_PTY_HOST_STALL_MS
    }
  }, 60_000)

  it('closes an ask a daemon before it left open, once the host it connects to answers', async () => {
    const h = home()
    writeFileSync(join(h, 'settings.json'), JSON.stringify({ ptyHost: true }))
    process.env.HOLON_FAKE_CLIS = '1'
    const holon = new Holon({ home: h, socketPath: join(h, 'holon.sock'), mcpEntry: '/dev/null' })
    try {
      await holon.restore()
      const id = (holon as any).awakeAsk(`${HOST_ASK}(pid 1) has not answered for 50 seconds.`)
      await holon.checkHost()
      expect(holon.listEscalations().find(e => e.id === id)?.status).toBe('answered')
    } finally { await holon.shutdown() }
  }, 60_000)
})
