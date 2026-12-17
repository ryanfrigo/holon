// The numbers that show a silent fault. On 2026-12-06 every seat read "running" while no second
// opinion had returned for two weeks and the Mac had slept 20 hours: liveness is not work.
import type { Pipeline } from './pipeline.ts'

export interface ActionLine { ts: string; caller: string | null; action: string; args?: Record<string, unknown> }
export interface Health {
  hours: number
  asks: number                      // second opinions asked (a failover is the same ask, not a new one)
  verdicts: number
  failovers: number
  sleptMin: number
  pausedMin: number                 // the org stood paused (a quota wall, a run window, a person)
  actions: Record<string, number>   // per head id; a head that did nothing is listed with 0
  merged: number                    // branches landed through merge_report
  untested: number                  // of those, the ones that ran no test command
  outside: number                   // merge commits on the base branch: merge_report fast-forwards, so each of these went round it
  faults: string[]
}

export function health(lines: ActionLine[], heads: string[], now: number, hours = 24, outside = 0, pipe?: Pipeline): Health {
  const from = now - hours * 3_600_000
  const recent = lines.filter(l => { const t = Date.parse(l.ts); return t >= from && t <= now })
  const count = (action: string) => recent.filter(l => l.action === action).length
  const failovers = count('reviewer_failover')
  // A failover logs a second second_opinion for the same question. Its first one can lie before the
  // window, so the count never goes below zero.
  const asks = Math.max(0, count('second_opinion') - failovers)
  const verdicts = count('verdict')
  // The app and the minute check both log a sleep, and one long sleep is also logged as its short
  // dark wakes: add up the union of the intervals, not the entries.
  const spans = recent.filter(l => l.action === 'slept')
    .map(l => { const end = Date.parse(l.ts); return [Math.max(from, end - (Number(l.args?.minutes) || 0) * 60_000), end] })
    .sort((a, b) => a[0] - b[0])
  let sleptMs = 0, edge = -Infinity
  for (const [a, b] of spans) { if (b > edge) { sleptMs += b - Math.max(a, edge); edge = b } }
  const sleptMin = Math.round(sleptMs / 60_000)
  // A pause shows as its resume (with the time it began) or, when still on, as the last pause line.
  const all = lines.filter(l => Date.parse(l.ts) <= now)
  const pauses = all.filter(l => l.action === 'resume' && typeof l.args?.since === 'string')
    .map(l => [Math.max(from, Date.parse(l.args!.since as string)), Date.parse(l.ts)] as [number, number])
  const last = all.findLast(l => l.action === 'pause' || l.action === 'resume')
  if (last?.action === 'pause') pauses.push([Math.max(from, Date.parse(last.ts)), now])
  let pausedMs = 0; edge = -Infinity
  for (const [a, b] of pauses.filter(([a, b]) => b > from && b > a).sort((x, y) => x[0] - y[0])) { if (b > edge) { pausedMs += b - Math.max(a, edge); edge = b } }
  const pausedMin = Math.round(pausedMs / 60_000)
  const why = all.findLast(l => l.action === 'pause' && typeof l.args?.reason === 'string')?.args?.reason as string | undefined
  const actions: Record<string, number> = Object.fromEntries(heads.map(h => [h, 0]))
  for (const l of recent) if (l.caller !== null && l.caller in actions) actions[l.caller]++
  const faults: string[] = []
  if (asks >= 3 && verdicts === 0) faults.push(`no verdict returned for ${asks} second opinions`)
  if (sleptMin >= 60) faults.push(`the computer slept ${sleptMin} min of the last ${hours} h`)
  if (pausedMin >= 60) faults.push(`the org stood paused ${pausedMin} min of the last ${hours} h${why ? ` (last reason: ${why.split(';')[0]})` : ''}`)
  const awakeH = hours - Math.max(sleptMin, pausedMin) / 60
  // One org landed 118 of 121 merges with no test command set, and 28 merges by hand against 8
  // through the tool, and no line anywhere said so.
  const landed = recent.filter(l => l.action === 'merged')
  const merged = landed.length
  const untested = landed.filter(l => !(l.args?.ms as { test?: number } | undefined)?.test && !l.args?.testsSkipped).length
  if (untested) faults.push(`${untested} of ${merged} merges ran no test (set the org test command)`)
  if (outside) faults.push(`${outside} merge commits reached the base branch outside merge_report: no test and no gate ran on them`)
  // Finished work that reaches nobody: on the base branch and not live, or on a branch nobody is on.
  const old = pipe?.waitingSince
  if (pipe && old && now - old > 60 * 60_000) faults.push(`${pipe.waiting.length} commits on ${pipe.branch} are not live; the oldest has waited ${Math.round((now - old) / 60_000)} min`)
  const left = pipe?.branches.filter(b => b.state === 'stranded' || (b.state === 'refused' && !b.seat)) ?? []
  if (left.length) faults.push(`${left.length} branches hold work that is not on ${pipe!.branch} and nobody moves them (${left.slice(0, 6).map(b => b.name).join(', ')}${left.length > 6 ? ', …' : ''}): merge each one, park it with a reason (git config branch.<name>.description), or delete it`)
  if (awakeH >= 4) for (const h of heads) if (!actions[h]) faults.push(`${h} did nothing in ${Math.round(awakeH)} h awake`)
  return { hours, asks, verdicts, failovers, sleptMin, pausedMin, actions, merged, untested, outside, faults }
}
