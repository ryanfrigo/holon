// How many org goal numbers moved toward their goal in the last N hours (default 24), from each org's goal-history.jsonl.
// Only a metric that measures an outside result counts: kind 'outcome' AND a direction (better: 'up' | 'down') in directive.json.
// Anything else is not counted: no kind, no direction, kind 'output' (the org's own work), service checks.
// A move is a new best: a reading better than every earlier reading. A decline never counts, and a number that
// dips (an outage, noise) and comes back to its old level moved nothing. The first reading is not a move.
// The count is of numbers, not moves: one metric that sets five new bests counts once.
// The holon org itself is left out: it measures the others.
// Usage: node scripts/goals-moved.ts [hours] [--list]
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(process.env.HOME!, '.holon')   // not HOLON_HOME: inside an org that points at the org's own home
const hours = Number(process.argv.slice(2).find(a => /^\d+(\.\d+)?$/.test(a)) ?? 24)
const since = Date.now() - hours * 3600_000
const homes: [string, string][] = [['root', root]]   // the first org lives in ~/.holon itself
const projects = join(root, 'projects')
if (existsSync(projects)) for (const p of readdirSync(projects)) if (p !== 'holon') homes.push([p, join(projects, p)])

const moved = new Set<string>()   // org + metric name
for (const [org, home] of homes) {
  const f = join(home, 'goal-history.jsonl')
  if (!existsSync(f)) continue
  // name -> direction, for metrics that are outcomes with a stated direction. Nothing else is counted.
  const better = new Map<string, 'up' | 'down'>()
  try {
    for (const m of JSON.parse(readFileSync(join(home, 'directive.json'), 'utf8')).goalMetrics ?? [])
      if (m?.kind === 'outcome' && (m.better === 'up' || m.better === 'down')) better.set(m.name, m.better)
  } catch {}
  const best = new Map<string, number>()
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue
    let e: { at: string; name: string; value: number; kind?: string }
    try { e = JSON.parse(line) } catch { continue }
    const dir = better.get(e.name)
    if (!dir || e.kind === 'output' || typeof e.value !== 'number') continue
    const prev = best.get(e.name)
    best.set(e.name, prev === undefined ? e.value : dir === 'up' ? Math.max(prev, e.value) : Math.min(prev, e.value))
    if (prev === undefined || !(dir === 'up' ? e.value > prev : e.value < prev)) continue
    if (Date.parse(e.at) < since) continue
    moved.add(`${org}\0${e.name}`)
    if (process.argv.includes('--list')) console.log(`${e.at} ${org}: ${e.name} ${prev} -> ${e.value}`)
  }
}
console.log(moved.size)
