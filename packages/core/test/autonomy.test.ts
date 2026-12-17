import { describe, expect, it } from 'vitest'
import {
  askClosedAt, classifyStill, combine, daemonStarts, escalationMetrics, lossEvents, mergeMetrics, orgReport, orgSnapTime,
  parseActions, parseLog, parseTerminal, pauses, secondOpinions, seatMinutes, sleepIntervals, union,
  type OrgSnap, type Snap,
} from '../src/autonomy.ts'

const T0 = Date.parse('2026-12-01T00:00:00Z')
const at = (min: number) => new Date(T0 + min * 60_000).toISOString()
const W = { from: T0, to: T0 + 24 * 60 * 60_000 }          // one day
const act = (min: number, action: string, args: Record<string, any> = {}, caller: string | null = null, target: string | null = null) =>
  JSON.stringify({ ts: at(min), caller, target, action, args })
const acts = (...lines: string[]) => parseActions(lines.join('\n'))

describe('parsing', () => {
  it('reads actions, skips torn lines, and sorts by time', () => {
    const a = parseActions([act(5, 'b'), '{"ts": broken', act(1, 'a')].join('\n'))
    expect(a.map(x => x.action)).toEqual(['a', 'b'])
    expect(a[0]!.args).toEqual({})
  })
  it('splits a terminal trace into snapshots', () => {
    const txt = `\n===== ${at(0)} [quiet]\nscreen one\n===== ${at(1)} [running]\nscreen two\nline 2`
    const s = parseTerminal(txt)
    expect(s.map(x => [x.state, x.text])).toEqual([['quiet', 'screen one'], ['running', 'screen two\nline 2']])
  })
  it('reads org snapshot file names and timestamped log lines', () => {
    expect(new Date(orgSnapTime('2026-10-23T17-12-04-197Z.json')).toISOString()).toBe('2026-10-23T17:12:04.197Z')
    expect(parseLog(`${at(0)} holon daemon listening on x\nno time here\n`)).toEqual([{ t: T0, text: 'holon daemon listening on x' }])
  })
})

describe('sleep', () => {
  it('takes the union of overlapping slept intervals, not their sum, and clips to the window', () => {
    const a = acts(
      act(100, 'slept', { minutes: 60 }),        // [40,100]
      act(102, 'slept', { minutes: 61 }),        // [41,102]: the same sleep logged twice
      act(130, 'slept', { minutes: 20 }),        // [110,130]
      act(10, 'slept', { minutes: 30 }),         // [-20,10]: clipped to [0,10]
    )
    expect(union([[1, 3], [2, 5], [7, 8]])).toEqual([[1, 5], [7, 8]])
    const iv = sleepIntervals(a, W)
    expect(iv.map(([x, y]) => [(x - T0) / 60_000, (y - T0) / 60_000])).toEqual([[0, 10], [40, 102], [110, 130]])
    expect(lossEvents(a, new Map(), W).sleepMin).toBe(10 + 62 + 20)
  })
})

describe('merges and deploys', () => {
  it('counts merged per day, LIVE deploys only, and refusals inside the window', () => {
    const a = acts(
      act(-5, 'merged'), act(10, 'merged'), act(20, 'merged'), act(30, 'merge_refused'),
      act(40, 'deployed', { output: 'deploy-queue: LIVE: abc123' }),
      act(50, 'deployed', { output: 'syntax error near unexpected token' }),
      act(24 * 60 + 1, 'merged'),
    )
    const m = mergeMetrics(a, W)
    expect(m).toMatchObject({ merged: 2, mergedPerDay: 2, deployed: 2, liveDeploys: 1, liveDeploysPerDay: 1, mergeRefused: 1 })
    expect(m.byDay).toEqual({ '2026-12-01': { merged: 2, live: 1 } })
  })
})

describe('owner escalations', () => {
  const a = acts(
    act(0, 'escalate', { id: 'e1' }, 'director-1'),          // answered plainly after 60 min
    act(60, 'answer', { id: 'e1', text: 'yes' }),
    act(10, 'escalate', { id: 'e2' }, 'director-1'),         // 2 items: closes on the second item
    act(40, 'answer', { id: 'e2', item: 1, text: 'a' }),
    act(130, 'answer', { id: 'e2', item: 2, text: 'b' }),
    act(20, 'escalate', { id: 'e3' }, 'director-1'),         // withdrawn by the asker
    act(50, 'withdraw', { id: 'e3', reason: 'decided' }, 'director-1'),
    act(23 * 60, 'escalate', { id: 'e4' }, 'director-1'),    // answered after the window: open at the end
    act(26 * 60, 'answer', { id: 'e4', text: 'late' }),
    act(30, 'escalate', { id: 'm1' }, 'holon'),              // machine ask
    act(31, 'answer', { id: 'm1', text: 'awake again' }, 'holon'),
    act(35, 'escalate', { id: 'l1' }, 'eng-1', 'director-1'), // to a lead
  )
  const escs = [{ id: 'e2', items: [{ text: 'a' }, { text: 'b' }] }]
  it('closes an itemised ask only when its last item is answered', () => {
    expect(askClosedAt('e2', a, 2)).toBe(T0 + 130 * 60_000)
    expect(askClosedAt('e2', a, 3)).toBeNull()
  })
  it('counts owner asks apart from machine and lead asks, and censors asks open at the end', () => {
    const e = escalationMetrics(a, escs, W, 4)
    expect(e).toMatchObject({ owner: 4, perMerged: 1, closed: 3, withdrawn: 1, openAtEnd: 1, machine: 1, machineClosed: 1, toLead: 1 })
    expect(e.waitHours).toMatchObject({ n: 3, median: 1, max: 2 })
    expect(e.waitHours.mean).toBeCloseTo((1 + 2 + 0.5) / 3)
    expect(e.openAgeHours.max).toBe(1)                       // e4: asked at 23:00, window ends 24:00
    expect(escalationMetrics(a, escs, W, 0).perMerged).toBeNull()
  })
})

describe('second opinions', () => {
  it('splits calls into answered, in flight, failover (loose, once each), lost to restart and timed out', () => {
    const a = acts(
      act(0, 'second_opinion', { id: 's1', cli: 'claude' }, 'dir'),
      act(5, 'verdict', { id: 's1', decision: 'approve' }),
      act(10, 'second_opinion', { id: 's2', cli: 'codex' }, 'dir'),
      act(12, 'message', {}, 'dir'),                         // the strict "next action" rule would miss this failover
      act(30, 'reviewer_failover', { from: 'codex' }, 'dir'),
      act(31, 'second_opinion', { id: 's3', cli: 'claude' }, 'dir'),   // no failover after it: timed out
      act(100, 'second_opinion', { id: 's4', cli: 'codex' }, 'eng'),
      act(110, 'restore', { terminals: 3 }),
      act(200, 'second_opinion', { id: 's5', cli: 'codex' }, 'eng'),   // nothing: timed out
      act(230, 'reviewer_failover', { from: 'codex' }, 'eng'),          // 30 min later: too late to pair
      act(24 * 60 - 30, 'second_opinion', { id: 's6' }, 'dir'),         // verdict after the window
      act(24 * 60 + 5, 'verdict', { id: 's6' }),
      act(24 * 60 - 10, 'second_opinion', { id: 's7' }, 'x'),           // deadline after the window
    )
    expect(secondOpinions(a, W)).toEqual({ calls: 7, answered: 1, inFlight: 2, failover: 1, lostToRestart: 1, timedOut: 2, failoverEvents: 2 })
  })

  it('counts a failover that found no next reviewer as no verdict, not as a failover', () => {
    const a = acts(
      act(0, 'second_opinion', { id: 's1', cli: 'codex' }, 'dir'),
      act(4, 'reviewer_failover', { from: 'codex', why: 'idle after a nudge' }, 'dir'),
      act(4, 'second_opinion_none', { tried: 'codex idle after a nudge', waitedMin: 4 }, 'dir'),
      act(10, 'second_opinion', { id: 's2', cli: 'codex' }, 'dir'),
      act(14, 'reviewer_failover', { from: 'codex', why: 'idle after a nudge' }, 'dir'),
      act(14, 'second_opinion', { id: 's3', cli: 'claude' }, 'dir'),
      act(16, 'verdict', { id: 's3' }),
    )
    expect(secondOpinions(a, W)).toMatchObject({ calls: 3, answered: 1, failover: 1, timedOut: 1 })
  })
})

describe('seat minutes', () => {
  const H = 60  // minutes
  const seat = (id: string) => ({ id, label: id, cli: 'claude' })
  const snaps: OrgSnap[] = [
    { t: T0 - 60_000, seats: [seat('a')] },                         // before the window: seeds seat a
    { t: T0 + 6 * H * 60_000, seats: [seat('a'), seat('b')] },      // b joins at 6h
    { t: T0 + 8 * H * 60_000, seats: [seat('a')] },                 // b leaves at 8h
  ]
  const a = acts(
    act(60, 'slept', { minutes: 60 }),                                       // asleep [0,60]
    act(2 * H, 'pause', { reason: 'paused from the dashboard' }), act(3 * H, 'resume'),          // owner [2h,3h]
    act(4 * H, 'pause', { reason: 'every model pool this org can use is out (claude)' }),        // quota [4h,5h]
    act(4 * H + 30, 'quota_reopen', { cli: 'claude' }),
    act(5 * H, 'resume'),
  )
  const screens = new Map<string, Snap[]>([
    ['a', [
      { t: T0 + 61 * 60_000, state: 'running', text: 'working' },     // one working tick at 61 min
      { t: T0 + 10 * H * 60_000, state: 'quiet', text: 'Do you want to proceed?\n1. Yes' },  // stuck from 10h
      { t: T0 + 12 * H * 60_000, state: 'quiet', text: "You've hit your usage limit" },        // walled from 12h
      { t: T0 + 14 * H * 60_000, state: 'quiet', text: '> ' },                                  // idle from 14h
    ]],
  ])
  it('gives each 15 s tick one state in priority order', () => {
    const m = seatMinutes(a, snaps, screens, W)
    expect(m.seats).toBe(2)
    expect(m.total).toBe(24 * 60 + 2 * 60)
    expect(m.asleep).toBe(60)
    expect(m.ownerPaused).toBe(60)
    expect(m.walledPause).toBe(60)
    // ticks at 10h, 12h and 14h hold a snapshot (a changed screen) so they count as working
    expect(m.working).toBe(4 * 0.25)
    expect(m.stuck).toBe(2 * 60 - 0.25)
    expect(m.walledScreen).toBe(2 * 60 - 0.25)
    expect(m.noScreen).toBe(120 + 1)                                 // seat b has no screen file; seat a none before 61 min
    expect(m.total).toBe(m.asleep + m.ownerPaused + m.walled + m.working + m.stuck + m.idle)
    expect(m.awakeUnpaused).toBe(m.total - 120)
    expect(m.lost).toBeCloseTo((m.idle + m.stuck + m.walled) / m.awakeUnpaused)
    expect(m.awakeHours).toBe(23)
    expect(m.workingPerAwakeHour).toBeCloseTo(1 / 23)
  })
  it('classifies a still screen', () => {
    expect(classifyStill(undefined)).toBe('idle')
    expect(classifyStill('Allow once\n')).toBe('stuck')
    expect(classifyStill('✻ Kneading… (running PreToolUse hook · 3m 1s)')).toBe('stuck')
    expect(classifyStill("API Error: Can't reach the API server")).toBe('stuck')
    expect(classifyStill('5h limit: 0%')).toBe('walled')
    expect(classifyStill('all done')).toBe('idle')
  })
  it('reads owner and quota pauses, including one open at the window start', () => {
    const p = pauses(acts(act(-600, 'pause', { reason: 'paused from the dashboard' }), act(30, 'resume')), W)
    expect(p).toHaveLength(1)
    expect(p[0]).toMatchObject({ quota: false, to: T0 + 30 * 60_000 })
  })
})

describe('loss events', () => {
  it('counts quota pause minutes held after a quota_reopen said the pool was open', () => {
    const a = acts(
      act(100, 'pause', { reason: 'every model pool this org can use is out (claude)' }),
      act(104, 'quota_reopen', { cli: 'claude' }),
      act(700, 'resume'),
      act(800, 'pause', { reason: 'every model pool this org can use is out (claude)' }),
      act(860, 'resume'),                                    // no reopen: nothing held
      act(900, 'heal', { issue: 'api-dropped' }), act(901, 'heal', { issue: 'quota' }),
    )
    const l = lossEvents(a, new Map(), W)
    expect(l.quotaPauseMin).toBe(600 + 60)
    expect(l.reopenHeldMin).toBe(596)
    expect(l.apiDroppedHeals).toBe(1)
  })
  it('finds login-expiry screens per seat', () => {
    const screens = new Map<string, Snap[]>([
      ['a', [{ t: T0 + 60_000, state: 'quiet', text: 'Login reached its time limit · Please run /login' }]],
      ['b', [{ t: T0 + 120_000, state: 'quiet', text: 'OAuth token has expired' }]],
      ['c', [{ t: T0 - 60_000, state: 'quiet', text: 'Please run /login' }]],   // before the window
    ])
    const l = lossEvents([], screens, W)
    expect(l.loginExpirySeats).toBe(2)
    expect(l.login['Please run /login']).toMatchObject({ snapshots: 1, seats: 1 })
    expect(l.login['OAuth token has expired']!.seats).toBe(1)
  })
  it('tells double, planned and unplanned daemon starts apart', () => {
    const daemon = parseLog([
      `${at(10)} holon daemon listening on s`,                             // planned: 1 min before OK
      `${at(100)} holon daemon listening on s`,                            // double start
      `${new Date(T0 + 100 * 60_000 + 400).toISOString()} another holon daemon (pid 1) already runs /x; not starting a second one`,
      `${at(200)} holon daemon listening on s`,                            // inside a long ship run (OK at 215)
      `${at(500)} holon daemon listening on s`,                            // unplanned
      `${at(24 * 60 + 5)} holon daemon listening on s`,                    // after the window
    ].join('\n'))
    const ship = parseLog([
      `${at(9)} restarting every daemon in a detached process`, `${at(11)} OK: every daemon restarted on main a`,
      `${at(195)} restarting every daemon in a detached process`, `${at(215)} OK: every daemon restarted on main b`,
    ].join('\n'))
    expect(daemonStarts(daemon, ship, W)).toEqual({ starts: 4, double: 1, planned: 2, unplanned: 1, unplannedAt: [at(500)] })
  })
})

describe('report', () => {
  it('builds one org and combines orgs, taking the sleep union across orgs', () => {
    const mk = (slug: string, sleptAt: number) => orgReport({
      slug, escs: [], orgSnaps: [], screens: new Map(), daemonLog: [], shipLog: [],
      acts: acts(act(sleptAt, 'slept', { minutes: 60 }), act(5, 'merged'), act(6, 'escalate', { id: 'x' }, 'd'), act(66, 'answer', { id: 'x' })),
    }, W)
    const a = mk('a', 60), b = mk('b', 90)                   // sleeps [0,60] and [30,90]
    const all = combine([a, b], W)
    expect(all.merges.merged).toBe(2)
    expect(all.escalations).toMatchObject({ owner: 2, perMerged: 1, closed: 2 })
    expect(all.escalations.waitHours.median).toBe(1)
    expect(all.loss.sleepMin).toBe(90)
    expect(a.loss.sleepMin + b.loss.sleepMin).toBe(120)
    expect(all.seats.awakeHours).toBe(24 - 1.5)
  })
})

