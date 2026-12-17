// Land a branch through the org's merge queue, as the human: rebase, tests, merge, then the deploy.
// For work of your own session. A commit made on the base branch by hand breaks the merge in test.
//   node scripts/land.ts <project-slug> <branch>
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HolonClient } from '../packages/core/src/client.ts'
import { listProjects, socketFor } from '../packages/core/src/projects.ts'

// Every seat's terminal inherits these from its daemon, and a call from here counts as the human's: no
// gate and no hold stops it. A seat landed a branch past the owner's hold this way (2026-12-11).
// This stops an accident, not intent: a seat can clear both variables.
if (process.env.HOLON_SOCKET || process.env.HOLON_TERMINAL_ID) { console.error('not merged: this terminal belongs to a Holon seat; hand in your branch with merge_report'); process.exit(1) }

const [slug, branch] = process.argv.slice(2)
const p = listProjects(join(homedir(), '.holon')).find(x => x.slug === slug)
if (!p || !branch) { console.error('usage: node scripts/land.ts <project-slug> <branch>'); process.exit(1) }
const c = await HolonClient.connect(socketFor(p.home))
try {
  const r = await c.call('land_branch', { branch })
  if (r.gated) console.log(`note: a gate holds these paths for a seat's branch; get one independent read of them: ${r.gated.join(', ')}`)
  console.log(r.merged ? `merged ${branch} as ${r.commit}; the deploy runs next (see the Pipeline tab)` : `not merged: ${r.reason}${r.conflicts?.length ? ` (${r.conflicts.join(', ')})` : ''}\n${r.output ?? ''}`)
  process.exitCode = r.merged ? 0 : 1
} catch (e) { console.error(`not merged: ${(e as Error).message}`); process.exitCode = 1 } finally { c.close() }
