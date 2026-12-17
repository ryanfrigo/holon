// Autonomy metrics for one org over a window [from, to): output, owner load, seat time, review
// health and work lost to sleep, crashes and expired logins. Pure functions over parsed files;
// scripts/autonomy-metrics.ts reads the files. Every count comes from actions.jsonl, the trace
// folder (org snapshots and terminal screens), escalations.json, daemon.log or ship-self.log.
import { hookHang, promptOn } from './watcher.ts'

export interface Act { ts: string; t: number; caller: string | null; target: string | null; action: string; args: Record<string, any> }
export interface Esc { id: string; items?: unknown[] }
export interface Snap { t: number; state: string; text: string }
export interface Seat { id: string; label?: string; cli?: string; model?: string }
export interface OrgSnap { t: number; seats: Seat[] }
export interface Window { from: number; to: number }
type Iv = [number, number]

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000
export const TICK_MS = 15_000                 // the daemon checks every screen this often (trace.ts)
export const SO_TIMEOUT_MS = 20 * MIN         // secondOpinion's default deadline
export const FAILOVER_PAIR_MS = 25 * MIN      // loose pairing: a failover from the same caller within this
export const RESTART_NEAR_SHIP_MS = 3 * MIN
export const DOUBLE_START_MS = 5_000
export const SHIP_RUN_MAX_MS = 30 * MIN       // longest ship-self run seen: 16 min (2026-12-07 01:54-02:10Z)

// ---- parsing ----

export function parseActions(text: string): Act[] {
  const out: Act[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const o = JSON.parse(line)
      const t = Date.parse(o.ts)
      if (!Number.isFinite(t) || typeof o.action !== 'string') continue
      out.push({ ts: o.ts, t, caller: o.caller ?? null, target: o.target ?? null, action: o.action, args: o.args ?? {} })
    } catch { /* a torn line */ }
  }
  return out.sort((a, b) => a.t - b.t)
}

// A terminal trace file: "\n===== <ISO> [running|quiet|exited]\n<screen>" repeated.
export function parseTerminal(text: string, keepFrom = -Infinity, keepTo = Infinity): Snap[] {
  const parts = text.split(/\n===== (\S+) \[(\w+)\]\n/)
  const out: Snap[] = []
  for (let i = 1; i + 2 < parts.length; i += 3) {
    const t = Date.parse(parts[i]!)
    if (!Number.isFinite(t) || t < keepFrom || t >= keepTo) continue
    out.push({ t, state: parts[i + 1]!, text: parts[i + 2] ?? '' })
  }
  return out.sort((a, b) => a.t - b.t)
}

// traces/<run>/org/2026-10-23T17-12-04-197Z.json -> ms
export function orgSnapTime(file: string): number {
  return Date.parse(file.replace(/\.json$/, '').replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z$/, 'T$1:$2:$3.$4Z'))
}

// Timestamped log lines ("<ISO> text"); lines without a leading time are dropped.
export function parseLog(text: string): { t: number; text: string }[] {
  const out: { t: number; text: string }[] = []
  for (const line of text.split('\n')) {
    const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\s(.*)$/.exec(line)
    if (m) out.push({ t: Date.parse(m[1]!), text: m[2]! })
  }
  return out
}

// ---- intervals ----

export function union(iv: Iv[], w?: Window): Iv[] {
  const c = iv.map(([a, b]): Iv => w ? [Math.max(a, w.from), Math.min(b, w.to)] : [a, b]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])
  const out: Iv[] = []
  for (const [a, b] of c) {
    const last = out[out.length - 1]
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}
export const ivMin = (iv: Iv[]) => iv.reduce((s, [a, b]) => s + b - a, 0) / MIN
function inside(iv: Iv[], t: number): boolean {     // iv sorted and disjoint
  let lo = 0, hi = iv.length - 1
  while (lo <= hi) {
    const m = (lo + hi) >> 1
    if (t < iv[m]![0]) hi = m - 1
    else if (t >= iv[m]![1]) lo = m + 1
    else return true
  }
  return false
}
const inW = (t: number, w: Window) => t >= w.from && t < w.to

// Mac sleep: each `slept` covers [ts - minutes, ts]. The same sleep is logged by more than one
// path and the entries overlap, so only the union is time (the raw sum exceeds the window).
export function sleepIntervals(acts: Act[], w: Window): Iv[] {
  return union(acts.filter(a => a.action === 'slept').map((a): Iv => [a.t - (Number(a.args.minutes) || 0) * MIN, a.t]), w)
}

export interface Pause { from: number; to: number; quota: boolean; reason: string }
// pause -> resume pairs from the whole log (a pause can start before the window). A pause whose
// reason names the model pools is a quota pause; every other pause is the owner's.
export function pauses(acts: Act[], w: Window): Pause[] {
  const out: Pause[] = []
  let open: Pause | null = null
  for (const a of acts) {
    if (a.t >= w.to) break
    if (a.action === 'pause' && !open) { const reason = String(a.args.reason ?? ''); open = { from: a.t, to: w.to, quota: /model pool/.test(reason), reason } }
    else if (a.action === 'resume' && open) { open.to = a.t; out.push(open); open = null }
  }
  if (open) out.push(open)
  return out.filter(p => p.to > w.from)
}

// ---- 1. merges and deploys ----

const day = (t: number) => new Date(t).toISOString().slice(0, 10)
const LIVE = /deploy-queue: LIVE:/
export function mergeMetrics(acts: Act[], w: Window) {
  const days = (w.to - w.from) / DAY
  const merged = acts.filter(a => a.action === 'merged' && inW(a.t, w))
  const deployed = acts.filter(a => a.action === 'deployed' && inW(a.t, w))
  const live = deployed.filter(a => LIVE.test(String(a.args.output ?? '')))
  const byDay: Record<string, { merged: number; live: number }> = {}
  for (const a of merged) (byDay[day(a.t)] ??= { merged: 0, live: 0 }).merged++
  for (const a of live) (byDay[day(a.t)] ??= { merged: 0, live: 0 }).live++
  return {
    days, merged: merged.length, mergedPerDay: merged.length / days,
    deployed: deployed.length, liveDeploys: live.length, liveDeploysPerDay: live.length / days,
    mergeRefused: acts.filter(a => a.action === 'merge_refused' && inW(a.t, w)).length,
    byDay,
  }
}

// ---- 2. owner escalations ----

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const n = s.length
  return {
    n, sum: s.reduce((x, y) => x + y, 0),
    median: n ? (n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2) : null,
    mean: n ? s.reduce((x, y) => x + y, 0) / n : null,
    max: n ? s[n - 1]! : null,
  }
}

// When an ask closed: the first withdraw, or the first answer with no item, or the answer that
// brings the distinct answered items up to the ask's item count (escalations.json). An ask whose
// item count is unknown closes on the answer of its highest item number seen.
export function askClosedAt(id: string, acts: Act[], items?: number): number | null {
  const seen = new Set<number>()
  const nItems = items ?? Math.max(0, ...acts.filter(a => a.action === 'answer' && a.args.id === id && a.args.item != null).map(a => Number(a.args.item)))
  for (const a of acts) {
    if (a.args.id !== id) continue
    if (a.action === 'withdraw') return a.t
    if (a.action !== 'answer') continue
    if (a.args.item == null) return a.t
    seen.add(Number(a.args.item))
    if (nItems > 0 && seen.size >= nItems) return a.t
  }
  return null
}

export function escalationMetrics(acts: Act[], escs: Esc[], w: Window, merged: number) {
  const items = new Map(escs.map(e => [e.id, Array.isArray(e.items) && e.items.length ? e.items.length : undefined]))
  const asks = acts.filter(a => a.action === 'escalate' && inW(a.t, w) && a.target == null)
  const owner = asks.filter(a => a.caller !== 'holon'), machine = asks.filter(a => a.caller === 'holon')
  const waits: number[] = [], openAges: number[] = []
  let withdrawn = 0
  for (const e of owner) {
    const id = String(e.args.id)
    const c = askClosedAt(id, acts, items.get(id))
    if (c != null && c < w.to) {
      waits.push((c - e.t) / HOUR)
      if (acts.some(a => a.action === 'withdraw' && a.args.id === id && a.t === c)) withdrawn++
    } else openAges.push((w.to - e.t) / HOUR)
  }
  const machineClosed = machine.filter(e => { const c = askClosedAt(String(e.args.id), acts, items.get(String(e.args.id))); return c != null && c < w.to }).length
  return {
    owner: owner.length, perMerged: merged ? owner.length / merged : null,
    closed: waits.length, withdrawn, openAtEnd: openAges.length,
    waitHours: stats(waits), openAgeHours: stats(openAges),
    machine: machine.length, machineClosed,
    toLead: acts.filter(a => a.action === 'escalate' && inW(a.t, w) && a.target != null).length,
    _waits: waits, _openAges: openAges,
  }
}

// ---- 3. seat-minutes by state ----

// Copy of the watcher's quota rule (watcher.ts, issue 'quota').
export const QUOTA_TEXT = /(hit your (?:[a-z0-9.]+ )?(?:usage )?limit|usage limit reached|rate limit(ed)? exceeded|5h limit: 0%|out of (credits|quota)|free limit reached|free usage exceeded|usage limit exceeded|go usage limit|used today.s free messages)/i
const API_DROP = /API Error: (?:Your computer went to sleep|Can't reach the API server|Connection (?:dropped|refused)|529 Overloaded|The response stopped arriving|Server error mid-response)/
const tail = (s: string, n: number) => s.split('\n').slice(-n).join('\n')

// A screen that did not change for a whole tick: why is the seat not working?
export function classifyStill(text: string | undefined): 'walled' | 'stuck' | 'idle' {
  if (!text) return 'idle'
  if (QUOTA_TEXT.test(tail(text, 12))) return 'walled'
  if (promptOn(text) || hookHang(text) || API_DROP.test(tail(text, 10))) return 'stuck'
  return 'idle'
}

// Seat lifetimes from the org snapshots: a seat lives from the first snapshot that lists it to
// the first later snapshot that does not. The last snapshot before the window seeds the start.
export function seatLifetimes(snaps: OrgSnap[], w: Window): Map<string, { seat: Seat; iv: Iv[] }> {
  const s = [...snaps].sort((a, b) => a.t - b.t)
  let start = s.findIndex(x => x.t >= w.from)
  start = start < 0 ? Math.max(0, s.length - 1) : Math.max(0, start - 1)
  const out = new Map<string, { seat: Seat; iv: Iv[] }>()
  let prev = new Set<string>()
  for (const snap of s.slice(start)) {
    if (snap.t >= w.to) break
    const at = Math.max(snap.t, w.from)
    const cur = new Set(snap.seats.map(x => x.id))
    for (const seat of snap.seats) {
      const e = out.get(seat.id) ?? { seat, iv: [] }
      out.set(seat.id, e)
      if (!prev.has(seat.id)) e.iv.push([at, w.to])
    }
    for (const id of prev) if (!cur.has(id)) out.get(id)!.iv.at(-1)![1] = at
    prev = cur
  }
  for (const [id, e] of out) { e.iv = e.iv.filter(([a, b]) => b > a); if (!e.iv.length) out.delete(id) }
  return out
}

export interface SeatMinutes {
  seats: number; total: number; asleep: number; ownerPaused: number
  walled: number; walledPause: number; walledScreen: number
  working: number; stuck: number; idle: number; noScreen: number
  awakeUnpaused: number; lost: number | null; awakeHours: number; workingPerAwakeHour: number | null
}

// Each 15 s tick of each live seat gets one state, in this order: asleep (Mac sleep union) >
// owner-paused > walled by a quota pause > working (a screen snapshot inside the tick, i.e. the
// screen changed) > the last screen before the tick says walled (limit text), stuck (prompt,
// hook hang, API drop) or idle. A seat with no screen file counts as idle (noScreen says how many
// minutes). lost = (idle + stuck + walled) / awake unpaused seat-minutes.
export function seatMinutes(acts: Act[], orgSnaps: OrgSnap[], screens: Map<string, Snap[]>, w: Window): SeatMinutes {
  const slept = sleepIntervals(acts, w)
  const ps = pauses(acts, w)
  const owner = union(ps.filter(p => !p.quota).map((p): Iv => [p.from, p.to]), w)
  const quota = union(ps.filter(p => p.quota).map((p): Iv => [p.from, p.to]), w)
  const m = { total: 0, asleep: 0, ownerPaused: 0, walledPause: 0, walledScreen: 0, working: 0, stuck: 0, idle: 0, noScreen: 0 }
  const q = TICK_MS / MIN
  const life = seatLifetimes(orgSnaps, w)
  for (const [id, { iv }] of life) {
    const s = screens.get(id) ?? []
    const cache = new Map<number, ReturnType<typeof classifyStill>>()
    let j = 0
    for (const [a, b] of iv) for (let t = Math.ceil(a / TICK_MS) * TICK_MS; t < b; t += TICK_MS) {
      m.total += q
      if (inside(slept, t)) { m.asleep += q; continue }
      if (inside(owner, t)) { m.ownerPaused += q; continue }
      if (inside(quota, t)) { m.walledPause += q; continue }
      while (j < s.length && s[j]!.t < t) j++
      const snap = s[j]
      if (snap && snap.t < t + TICK_MS && snap.state !== 'exited') { m.working += q; continue }
      const last = snap && snap.t < t + TICK_MS ? snap : s[j - 1]
      if (!last) { m.idle += q; m.noScreen += q; continue }
      let c = cache.get(last.t)
      if (!c) { c = classifyStill(last.text); cache.set(last.t, c) }
      if (c === 'walled') m.walledScreen += q
      else if (c === 'stuck') m.stuck += q
      else m.idle += q
    }
  }
  const walled = m.walledPause + m.walledScreen
  const awakeUnpaused = m.total - m.asleep - m.ownerPaused
  const awakeHours = ((w.to - w.from) / MIN - ivMin(slept)) / 60
  return {
    seats: life.size, ...m, walled, awakeUnpaused,
    lost: awakeUnpaused > 0 ? (m.idle + m.stuck + walled) / awakeUnpaused : null,
    awakeHours, workingPerAwakeHour: awakeHours > 0 ? m.working / awakeHours : null,
  }
}

// ---- 4. second opinions ----

// For each second_opinion asked in the window, in order:
//   answered   = a verdict with the same id before the window end;
//   inFlight   = a verdict after the end, or nothing yet and the deadline is after the end;
//   failover   = a reviewer_failover from the same caller within 25 min and not after that
//                caller's next second_opinion (loose pairing; failovers carry no id, and the strict
//                "next action of the caller" rule misses some). Each failover pairs once;
//   lostToRestart = a restore or restore_paused within 20 min;
//   timedOut   = none of these (a timeout is never logged).
export function secondOpinions(acts: Act[], w: Window) {
  const verdict = new Map<string, number>()
  for (const a of acts) if (a.action === 'verdict' && !verdict.has(String(a.args.id))) verdict.set(String(a.args.id), a.t)
  const calls = acts.map((a, i) => ({ a, i })).filter(x => x.a.action === 'second_opinion' && inW(x.a.t, w))
  const used = new Set<number>()
  const r = { calls: calls.length, answered: 0, inFlight: 0, failover: 0, lostToRestart: 0, timedOut: 0 }
  for (const { a: s, i } of calls) {
    const v = verdict.get(String(s.args.id))
    if (v != null && v < w.to) { r.answered++; continue }
    if (v != null) { r.inFlight++; continue }
    let next = Infinity
    for (let k = i + 1; k < acts.length; k++) if (acts[k]!.action === 'second_opinion' && acts[k]!.caller === s.caller) { next = k; break }
    let f = -1
    for (let k = i + 1; k < acts.length && k <= next; k++) {
      const x = acts[k]!
      if (x.t - s.t > FAILOVER_PAIR_MS || x.t >= w.to) break
      if (x.action === 'reviewer_failover' && x.caller === s.caller && !used.has(k)) { f = k; break }
    }
    if (f >= 0) {
      used.add(f)
      // No reviewer after the failover (second_opinion_none before the caller asks again): the asker
      // got no verdict, so it counts with the timeouts, not as a failover that was answered.
      const none = acts.some((a, k) => k > f && k < next && a.action === 'second_opinion_none' && a.caller === s.caller && a.t < w.to)
      if (none) r.timedOut++
      else r.failover++
      continue
    }
    if (acts.some(a => (a.action === 'restore' || a.action === 'restore_paused') && a.t >= s.t && a.t - s.t <= SO_TIMEOUT_MS && a.t < w.to)) { r.lostToRestart++; continue }
    if (s.t + SO_TIMEOUT_MS > w.to) { r.inFlight++; continue }
    r.timedOut++
  }
  return { ...r, failoverEvents: acts.filter(a => a.action === 'reviewer_failover' && inW(a.t, w)).length }
}

// ---- 5. loss events ----

export const LOGIN_EXPIRY = ['Login reached its time limit', 'Please run /login', 'OAuth token has expired'] as const

// Daemon starts ("holon daemon listening") in the window. A start that is followed within 5 s by
// "another holon daemon ... already runs" is a double start. A start is planned when it lies within
// 3 min of a ship-self "OK: every daemon restarted" line, or inside a ship-self restart run (from
// "restarting every daemon" to its OK line: a run that waits on seats mid-command restarts some
// orgs more than 3 min before the OK). The rest are unplanned (crash, launchd, by hand).
export function daemonStarts(daemonLog: { t: number; text: string }[], shipLog: { t: number; text: string }[], w: Window) {
  const ok = shipLog.filter(l => /OK: every daemon restarted/.test(l.text)).map(l => l.t)
  const runs: Iv[] = shipLog.filter(l => /restarting every daemon/.test(l.text)).flatMap((l): Iv[] => {
    const end = ok.find(t => t >= l.t)
    return end != null && end - l.t <= SHIP_RUN_MAX_MS ? [[l.t, end]] : []
  })
  const another = daemonLog.filter(l => /another holon daemon .*already runs/.test(l.text)).map(l => l.t)
  const starts = daemonLog.filter(l => /holon daemon listening/.test(l.text) && inW(l.t, w))
  let double = 0, planned = 0, unplanned = 0
  const unplannedAt: string[] = []
  for (const s of starts) {
    if (another.some(t => t >= s.t && t - s.t <= DOUBLE_START_MS)) double++
    else if (ok.some(t => Math.abs(t - s.t) <= RESTART_NEAR_SHIP_MS) || runs.some(([a, b]) => s.t >= a && s.t <= b)) planned++
    else { unplanned++; unplannedAt.push(new Date(s.t).toISOString()) }
  }
  return { starts: starts.length, double, planned, unplanned, unplannedAt }
}

export function lossEvents(acts: Act[], screens: Map<string, Snap[]>, w: Window, logs?: { daemon: { t: number; text: string }[]; ship: { t: number; text: string }[] }) {
  const slept = sleepIntervals(acts, w)
  // Quota pause minutes held after a quota_reopen said the pool was open again.
  let reopenHeldMin = 0, quotaPauseMin = 0
  for (const p of pauses(acts, w).filter(p => p.quota)) {
    const a = Math.max(p.from, w.from), b = Math.min(p.to, w.to)
    quotaPauseMin += (b - a) / MIN
    const re = acts.find(x => x.action === 'quota_reopen' && x.t > p.from && x.t < p.to)
    if (re) reopenHeldMin += Math.max(0, b - Math.max(re.t, a)) / MIN
  }
  const login: Record<string, { snapshots: number; seats: number; first: string | null; last: string | null }> = {}
  for (const phrase of LOGIN_EXPIRY) {
    let n = 0, first = Infinity, last = -Infinity
    const seats = new Set<string>()
    for (const [id, s] of screens) for (const x of s) {
      if (!inW(x.t, w) || !x.text.includes(phrase)) continue
      n++; seats.add(id); first = Math.min(first, x.t); last = Math.max(last, x.t)
    }
    login[phrase] = { snapshots: n, seats: seats.size, first: n ? new Date(first).toISOString() : null, last: n ? new Date(last).toISOString() : null }
  }
  const loginSeats = new Set<string>()
  for (const [id, s] of screens) if (s.some(x => inW(x.t, w) && LOGIN_EXPIRY.some(p => x.text.includes(p)))) loginSeats.add(id)
  return {
    sleepMin: ivMin(slept), sleptEvents: acts.filter(a => a.action === 'slept' && inW(a.t, w)).length,
    daemon: logs ? daemonStarts(logs.daemon, logs.ship, w) : null,
    loginExpirySeats: loginSeats.size, login,
    apiDroppedHeals: acts.filter(a => a.action === 'heal' && a.args.issue === 'api-dropped' && inW(a.t, w)).length,
    quotaPauseMin, reopenHeldMin,
    _slept: slept,
  }
}

// ---- one org ----

export interface OrgInput {
  slug: string; acts: Act[]; escs: Esc[]; orgSnaps: OrgSnap[]; screens: Map<string, Snap[]>
  daemonLog: { t: number; text: string }[]; shipLog: { t: number; text: string }[]
}
export function orgReport(o: OrgInput, w: Window) {
  const merges = mergeMetrics(o.acts, w)
  return {
    slug: o.slug,
    merges,
    escalations: escalationMetrics(o.acts, o.escs, w, merges.merged),
    seats: seatMinutes(o.acts, o.orgSnaps, o.screens, w),
    secondOpinions: secondOpinions(o.acts, w),
    loss: lossEvents(o.acts, o.screens, w, { daemon: o.daemonLog, ship: o.shipLog }),
  }
}
export type OrgReport = ReturnType<typeof orgReport>

// The combined row adds counts and seat-minutes across orgs. Mac sleep is one machine, so its
// minutes are the union across orgs, not a sum; wait stats pool every org's asks.
export function combine(rs: OrgReport[], w: Window) {
  const sum = (f: (r: OrgReport) => number | null | undefined) => rs.reduce((s, r) => s + (f(r) ?? 0), 0)
  const days = (w.to - w.from) / DAY
  const merged = sum(r => r.merges.merged), live = sum(r => r.merges.liveDeploys), owner = sum(r => r.escalations.owner)
  const sleep = union(rs.flatMap(r => r.loss._slept), w)
  const seatKeys = ['seats', 'total', 'asleep', 'ownerPaused', 'walled', 'walledPause', 'walledScreen', 'working', 'stuck', 'idle', 'noScreen', 'awakeUnpaused'] as const
  const seats = Object.fromEntries(seatKeys.map(k => [k, sum(r => r.seats[k])])) as Record<typeof seatKeys[number], number>
  const awakeHours = ((w.to - w.from) / MIN - ivMin(sleep)) / 60
  return {
    slug: 'ALL',
    merges: { days, merged, mergedPerDay: merged / days, deployed: sum(r => r.merges.deployed), liveDeploys: live, liveDeploysPerDay: live / days, mergeRefused: sum(r => r.merges.mergeRefused) },
    escalations: {
      owner, perMerged: merged ? owner / merged : null, closed: sum(r => r.escalations.closed), withdrawn: sum(r => r.escalations.withdrawn),
      openAtEnd: sum(r => r.escalations.openAtEnd), waitHours: stats(rs.flatMap(r => r.escalations._waits)),
      openAgeHours: stats(rs.flatMap(r => r.escalations._openAges)),
      machine: sum(r => r.escalations.machine), machineClosed: sum(r => r.escalations.machineClosed), toLead: sum(r => r.escalations.toLead),
    },
    seats: {
      ...seats, lost: seats.awakeUnpaused > 0 ? (seats.idle + seats.stuck + seats.walled) / seats.awakeUnpaused : null,
      awakeHours, workingPerAwakeHour: awakeHours > 0 ? seats.working / awakeHours : null,
    },
    secondOpinions: {
      calls: sum(r => r.secondOpinions.calls), answered: sum(r => r.secondOpinions.answered), inFlight: sum(r => r.secondOpinions.inFlight),
      failover: sum(r => r.secondOpinions.failover), lostToRestart: sum(r => r.secondOpinions.lostToRestart), timedOut: sum(r => r.secondOpinions.timedOut),
      failoverEvents: sum(r => r.secondOpinions.failoverEvents),
    },
    loss: {
      sleepMin: ivMin(sleep),
      daemon: { starts: sum(r => r.loss.daemon?.starts), double: sum(r => r.loss.daemon?.double), planned: sum(r => r.loss.daemon?.planned), unplanned: sum(r => r.loss.daemon?.unplanned) },
      loginExpirySeats: sum(r => r.loss.loginExpirySeats), apiDroppedHeals: sum(r => r.loss.apiDroppedHeals),
      quotaPauseMin: sum(r => r.loss.quotaPauseMin), reopenHeldMin: sum(r => r.loss.reopenHeldMin),
    },
  }
}
