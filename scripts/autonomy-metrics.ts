// Autonomy metrics per org for a window: merges and LIVE deploys per day, owner asks and their
// waits, seat-minutes by state (asleep, paused, walled, working, stuck, idle), second-opinion
// outcomes, and work lost to sleep, daemon restarts, expired logins and over-held quota pauses.
//
//   node scripts/autonomy-metrics.ts --from 2026-11-26T00:00:00Z --to 2026-12-10T18:00:00Z [--org slug ...] [--json]
//
// Read-only. Everything is read on this machine; nothing is sent to any model.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { listProjects } from '../packages/core/src/projects.ts'
import { combine, orgReport, orgSnapTime, parseActions, parseLog, parseTerminal, type Esc, type OrgSnap, type Snap, type Window } from '../packages/core/src/autonomy.ts'

const argv = process.argv.slice(2)
const flag = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined }
const orgs = argv.flatMap((a, i) => (a === '--org' && argv[i + 1] ? [argv[i + 1]!] : []))
const from = Date.parse(flag('--from') ?? ''), to = Date.parse(flag('--to') ?? '')
if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
  console.error('usage: node scripts/autonomy-metrics.ts --from ISO --to ISO [--org slug ...] [--json]')
  process.exit(1)
}
const w: Window = { from, to }
const root = process.env.HOLON_HOME || join(homedir(), '.holon')
const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '')
const shipLog = parseLog(read(join(root, 'ship-self.log')))

function load(slug: string, home: string) {
  const acts = parseActions(read(join(home, 'actions.jsonl')))
  let escs: Esc[] = []
  try { const e = JSON.parse(read(join(home, 'escalations.json')) || '[]'); escs = Array.isArray(e) ? e : Object.values(e) } catch { /* none */ }
  // The live trace run is the newest folder in traces/.
  const runs = existsSync(join(home, 'traces')) ? readdirSync(join(home, 'traces')).sort() : []
  const run = runs.length ? join(home, 'traces', runs.at(-1)!) : null
  const orgSnaps: OrgSnap[] = []
  const screens = new Map<string, Snap[]>()
  if (run && existsSync(join(run, 'org'))) {
    const files = readdirSync(join(run, 'org')).map(f => ({ f, t: orgSnapTime(f) })).filter(x => Number.isFinite(x.t)).sort((a, b) => a.t - b.t)
    const k = files.findIndex(x => x.t >= from)
    for (const { f, t } of files.slice(k < 0 ? Math.max(0, files.length - 1) : Math.max(0, k - 1))) {
      if (t >= to) break
      try { orgSnaps.push({ t, seats: JSON.parse(readFileSync(join(run, 'org', f), 'utf8')) }) } catch { /* torn */ }
    }
    const ids = new Set(orgSnaps.flatMap(s => s.seats.map(x => x.id)))
    const dir = join(run, 'terminals')
    for (const f of existsSync(dir) ? readdirSync(dir) : []) {
      const id = [...ids].find(i => f.endsWith('-' + i + '.txt'))
      if (!id || statSync(join(dir, f)).mtimeMs < from) continue
      // Keep the window's snapshots plus the last one before it (it says what an unchanged screen shows).
      const all = parseTerminal(readFileSync(join(dir, f), 'utf8'), -Infinity, to)
      const k = all.findIndex(s => s.t >= from)
      screens.set(id, k < 0 ? all.slice(-1) : all.slice(Math.max(0, k - 1)))
    }
  }
  return { slug, acts, escs, orgSnaps, screens, daemonLog: parseLog(read(join(home, 'daemon.log'))), shipLog }
}

const projects = listProjects(root).filter(p => !orgs.length || orgs.includes(p.slug))
const reports = projects.map(p => orgReport(load(p.slug, p.home), w))
const all = combine(reports, w)

if (argv.includes('--json')) {
  const strip = (o: any): any => JSON.parse(JSON.stringify(o, (k, v) => (k.startsWith('_') ? undefined : v)))
  console.log(JSON.stringify({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), orgs: reports.map(strip), combined: all }, null, 1))
  process.exit(0)
}

const f1 = (x: number | null | undefined, d = 1) => (x == null ? '-' : x.toFixed(d))
const r0 = (x: number | null | undefined) => (x == null ? '-' : String(Math.round(x)))
const pct = (x: number | null | undefined) => (x == null ? '-' : (x * 100).toFixed(0) + '%')
type Row = typeof all
const rows: Row[] = [...reports as unknown as Row[], all]
function table(title: string, cols: [string, (r: Row) => string][]) {
  const cells = [cols.map(c => c[0]), ...rows.map(r => cols.map(c => c[1](r)))]
  const width = cols.map((_, i) => Math.max(...cells.map(row => row[i]!.length)))
  console.log(`\n${title}`)
  cells.forEach((row, n) => {
    console.log(row.map((c, i) => (i ? c.padStart(width[i]!) : c.padEnd(width[i]!))).join('  '))
    if (n === 0 || n === rows.length - 1) console.log(width.map(x => '-'.repeat(x)).join('  '))
  })
}
console.log(`Autonomy metrics ${new Date(from).toISOString()} to ${new Date(to).toISOString()} (${f1(all.merges.days, 2)} days)`)
table('Output and owner asks (waits in hours, closed asks only; open asks are censored at the end)', [
  ['org', r => r.slug],
  ['merged', r => r0(r.merges.merged)], ['merged/day', r => f1(r.merges.mergedPerDay, 2)],
  ['LIVE', r => r0(r.merges.liveDeploys)], ['LIVE/day', r => f1(r.merges.liveDeploysPerDay, 2)], ['refused', r => r0(r.merges.mergeRefused)],
  ['owner asks', r => r0(r.escalations.owner)], ['asks/merged', r => f1(r.escalations.perMerged, 2)],
  ['closed', r => r0(r.escalations.closed)], ['open@end', r => r0(r.escalations.openAtEnd)],
  ['wait med', r => f1(r.escalations.waitHours.median, 2)], ['wait mean', r => f1(r.escalations.waitHours.mean, 2)], ['wait max', r => f1(r.escalations.waitHours.max, 1)],
  ['machine asks', r => r0(r.escalations.machine)],
])
table('Seat-minutes (lost = idle+stuck+walled over awake unpaused seat-min; work/awake h = working seat-min per awake hour)', [
  ['org', r => r.slug], ['seats', r => r0(r.seats.seats)], ['total', r => r0(r.seats.total)], ['asleep', r => r0(r.seats.asleep)],
  ['owner-paused', r => r0(r.seats.ownerPaused)], ['walled', r => r0(r.seats.walled)], ['(pause', r => r0(r.seats.walledPause)], ['screen)', r => r0(r.seats.walledScreen)],
  ['working', r => r0(r.seats.working)], ['stuck', r => r0(r.seats.stuck)], ['idle', r => r0(r.seats.idle)],
  ['lost', r => pct(r.seats.lost)], ['work/awake h', r => f1(r.seats.workingPerAwakeHour, 1)],
])
table('Second opinions (failover = same caller within 25 min, loose pairing)', [
  ['org', r => r.slug], ['calls', r => r0(r.secondOpinions.calls)], ['answered', r => r0(r.secondOpinions.answered)],
  ['in flight', r => r0(r.secondOpinions.inFlight)], ['failover', r => r0(r.secondOpinions.failover)],
  ['restart', r => r0(r.secondOpinions.lostToRestart)], ['timed out', r => r0(r.secondOpinions.timedOut)], ['failover events', r => r0(r.secondOpinions.failoverEvents)],
])
table('Loss events (sleep = union of slept intervals; ALL = union across orgs)', [
  ['org', r => r.slug], ['sleep min', r => r0(r.loss.sleepMin)], ['daemon starts', r => r0(r.loss.daemon?.starts)],
  ['double', r => r0(r.loss.daemon?.double)], ['planned', r => r0(r.loss.daemon?.planned)], ['unplanned', r => r0(r.loss.daemon?.unplanned)],
  ['login-expiry seats', r => r0(r.loss.loginExpirySeats)], ['api-dropped heals', r => r0(r.loss.apiDroppedHeals)],
  ['quota pause min', r => r0(r.loss.quotaPauseMin)], ['held after reopen', r => r0(r.loss.reopenHeldMin)],
])
for (const r of reports) {
  const d = r.loss.daemon?.unplannedAt ?? []
  const login = Object.entries(r.loss.login).filter(([, v]) => v.snapshots).map(([k, v]) => `"${k}" ${v.seats} seats ${v.first?.slice(5, 16)}..${v.last?.slice(5, 16)}`)
  const days = Object.entries(r.merges.byDay).sort().map(([k, v]) => `${k.slice(5)} ${v.merged}/${v.live}`)
  console.log(`\n${r.slug}: merged/LIVE by day: ${days.join(', ') || 'none'}`)
  if (d.length) console.log(`  unplanned daemon starts: ${d.map(x => x.slice(5, 16)).join(', ')}`)
  if (login.length) console.log(`  login expiry: ${login.join('; ')}`)
}
