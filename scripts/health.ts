// The org's health in the last 24 h, for the board memo: second opinions asked and answered, minutes
// asleep, actions per head. A FAULT line means the org looked alive and was not working.
//   node --experimental-strip-types scripts/health.ts <project-slug> [hours]
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { health, type ActionLine } from '../packages/core/src/health.ts'
import { pipeline, type Pipeline } from '../packages/core/src/pipeline.ts'
import { listProjects } from '../packages/core/src/projects.ts'

const [slug, hours] = process.argv.slice(2)
const p = listProjects(join(homedir(), '.holon')).find(x => x.slug === slug)
if (!p) { console.error(`no project "${slug}"`); process.exit(1) }
const read = (f: string) => existsSync(join(p.home, f)) ? readFileSync(join(p.home, f), 'utf8') : ''
const log = read('actions.jsonl')
const lines = log.split('\n').flatMap(l => { try { return l ? [JSON.parse(l) as ActionLine] : [] } catch { return [] } })
const org = JSON.parse(read('org.json') || '[]') as { id: string; label: string; lead?: boolean; readOnly?: boolean; parentId: string | null }[]
const top = org.find(n => n.parentId === null)?.id
const heads = org.filter(n => n.lead && !n.readOnly && (n.parentId === null || n.parentId === top))
const span = Number(hours) || 24
// merge_report fast-forwards the base branch, so a merge commit on its first-parent line went round the tool.
let outside = 0, pipe: Pipeline | undefined
try {
  const { workspace: ws, deployBranch, deployed } = JSON.parse(read('directive.json') || '{}') as { workspace?: string; deployBranch?: string; deployed?: string }
  if (ws) outside = execFileSync('git', ['-C', ws, 'log', '--merges', '--first-parent', `--since=${new Date(Date.now() - span * 3_600_000).toISOString()}`, '--format=%h'], { encoding: 'utf8' }).split('\n').filter(Boolean).length
  if (ws && deployBranch) pipe = await pipeline({ workspace: ws, branch: deployBranch, deployed, seats: JSON.parse(read('org.json') || '[]'), log })
} catch { /* no repo, no count */ }
const h = health(lines, heads.map(n => n.id), Date.now(), span, outside, pipe)
const name = (id: string) => heads.find(n => n.id === id)?.label ?? id
// Two counts, not a fraction: a verdict can answer a question asked before the window began.
console.log(`Org health, last ${h.hours} h: second opinions asked ${h.asks}, verdicts ${h.verdicts}, failovers ${h.failovers}; asleep ${h.sleptMin} min, paused ${h.pausedMin} min; merges ${h.merged} by the tool (${h.untested} untested), ${h.outside} outside it`)
console.log(`Actions per head: ${Object.entries(h.actions).map(([id, n]) => `${name(id)} ${n}`).join(', ')}`)
for (const f of h.faults) console.log(`FAULT: ${heads.reduce((s, n) => s.replace(n.id, n.label), f)}`)
if (!h.faults.length) console.log('No fault.')
