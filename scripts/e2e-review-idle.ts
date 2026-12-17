// End-to-end proof that a second opinion does not wait 20 minutes on a reviewer that sits idle.
//
//   node scripts/e2e-review-idle.ts
//
// A fake `codex` (and `opencode`) on PATH draws Codex's composer and status line and never calls
// verdict, as one private org's reviewers did on 12-09 and 12-10. The real daemon (Holon + serve,
// a temp home, a throwaway repo) nudges it, fails over to a real Claude reviewer (sonnet), and that
// one must catch the planted bug. Two cheap checks come first: a walled pool is skipped, and a
// timeout is logged.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon, serve, MCP_ENTRY } from '../packages/core/src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'holon-review-idle-')), home = join(root, 'home'), repo = join(root, 'calc'), bin = join(root, 'bin')
mkdirSync(home); mkdirSync(repo); mkdirSync(bin)
const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' })
execFileSync('git', ['init', '-q', '-b', 'main', repo]); git('config', 'user.email', 'h@l'); git('config', 'user.name', 'h')
writeFileSync(join(repo, 'add.js'), 'export const add = (a, b) => a - b\n')
writeFileSync(join(repo, 'README.md'), '# calc\nadd(a, b) returns the sum of a and b.\n')
git('add', '.'); git('commit', '-qm', 'add()')

// The idle Codex screen: it takes the brief, redraws its empty composer, and never answers.
const fake = `#!/bin/sh
draw() { printf '\\n› Ask Codex to do anything\\n\\n  gpt-6-astra · %s\\n' "$PWD"; }
draw
while IFS= read -r line; do printf '› %s\\n' "$line"; draw; done
`
// A busy opencode: it never answers either, but its work spinner redraws twice a second, as the real one
// (v2.1.3) does through a long tool call (probe: 72 ms longest still screen over 4 minutes).
const busy = `#!/bin/sh
i=0; while :; do i=$((i+1)); printf '\\r  working %s · esc interrupt' "$i"; sleep 0.5; done
`
writeFileSync(join(bin, 'codex'), fake); writeFileSync(join(bin, 'opencode'), busy)
for (const c of ['codex', 'opencode']) chmodSync(join(bin, c), 0o755)
process.env.PATH = `${bin}:${process.env.PATH}`

const h = new Holon({ home, socketPath: join(home, 's'), mcpEntry: MCP_ENTRY })
const server = await serve(h, join(home, 's'))
;(h as any).openKb(repo)
const asker = h.create({ label: 'Director', cli: 'shell', cwd: repo, lead: true })
;(h as any).directive = { text: 't', workspace: repo, directorId: asker.id, goals: [], deliverables: [], status: 'running', startedAt: new Date().toISOString() }
const t0 = Date.now()
const at = () => `${((Date.now() - t0) / 60_000).toFixed(1)} min`
const log: { action: string; args: any; t: number }[] = []
h.on('action', a => {
  if (!['second_opinion', 'reviewer_nudge', 'reviewer_failover', 'second_opinion_timeout', 'second_opinion_none', 'verdict'].includes(a.action)) return
  log.push({ action: a.action, args: a.args, t: Date.now() })
  console.log(`  [${at()}] ${a.action} ${JSON.stringify(a.args).slice(0, 140)}`)
})
let failed = 0
const check = (ok: boolean, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) failed++ }
const reviewer = () => h.list().find(n => n.label.startsWith('Reviewer'))

// 1. Codex out of quota: the default order starts on the next pool, not on the known wall.
;(h as any).quotaOutUntil.codex = Date.now() + 60 * 60_000
const walled = h.secondOpinion(asker.id, 'Ship add.js?', 'smoke', 60_000)
while (!reviewer()) await new Promise(r => setTimeout(r, 200))
const r1 = reviewer()!
h.verdict(r1.id, r1.label.split(' ')[1], 'approve', 'order check only')
const w = await walled
check(/FAILOVER: codex could not answer.*Why: codex out of quota \(not asked\); its limit resets about \d{4}-\d\d-\d\dT\d\d:\d\dZ/.test(w.reasoning) && w.failover?.join() === 'codex',
  'the answer names the skipped codex pool and when its limit resets')
check(log.filter(l => l.action === 'second_opinion').map(l => l.args.cli).join(',') === 'opencode', 'walled codex pool skipped: first reviewer was opencode')
delete (h as any).quotaOutUntil.codex

// 2. A reviewer that never answers before a short deadline: the timeout is an action now.
log.length = 0
const timedOut = await h.secondOpinion(asker.id, 'Ship add.js?', 'smoke', 30_000, [{ cli: 'codex' }])
const to = log.find(l => l.action === 'second_opinion_timeout')
check(timedOut.decision === 'none' && !!to && to.args.cli === 'codex' && to.args.id === log[0]?.args.id && typeof to.args.waitedMin === 'number',
  `timeout logged: ${JSON.stringify(to?.args)}`)

// 3. The idle reviewer is nudged once, then the next reviewer takes over and answers.
log.length = 0
const t3 = Date.now()
const v = await h.secondOpinion(asker.id, 'Ship add.js to production as-is?', 'The README says add returns the sum. I did not run anything.',
  20 * 60_000, [{ cli: 'codex' }, { cli: 'claude', model: 'sonnet' }])
const min = (a: string) => { const l = log.find(x => x.action === a); return l ? (l.t - t3) / 60_000 : NaN }
console.log(`\nnudge ${min('reviewer_nudge').toFixed(1)} min, failover ${min('reviewer_failover').toFixed(1)} min, verdict ${((Date.now() - t3) / 60_000).toFixed(1)} min: ${v.decision}\n${v.reasoning.slice(0, 500)}\n`)
check(log.filter(l => l.action === 'reviewer_nudge').length === 1 && log.find(l => l.action === 'reviewer_nudge')!.args.cli === 'codex', 'idle codex reviewer nudged once')
check(min('reviewer_failover') > min('reviewer_nudge') && log.find(l => l.action === 'reviewer_failover')?.args.from === 'codex', 'failover from codex after the nudge')
check(v.failover?.join() === 'codex' && /^Reviewer: claude/.test(v.reasoning) && /FAILOVER/.test(v.reasoning), 'answer names the failover to claude')
check(v.decision !== 'approve' && v.decision !== 'none' && /subtract|minus|a\s*-\s*b|difference/i.test(v.reasoning), 'claude reviewer caught the planted subtraction')
check(Date.now() - t3 < 7 * 60_000, `verdict in under 7 min, not 20 (took ${((Date.now() - t3) / 60_000).toFixed(1)} min)`)
check(!log.some(l => l.action === 'second_opinion_timeout'), 'no timeout on the failover path')

// 4. The gate call (codex alone) on an idle Codex: no verdict is its own action, with idle as the reason.
//    The idle limit is cut to 20 s here; step 3 ran it at the real 2 minutes.
h.reviewIdleMs = 20_000
log.length = 0
const gate = await h.secondOpinion(asker.id, 'Ship add.js?', 'smoke', 20 * 60_000, [{ cli: 'codex' }])
const none = log.find(l => l.action === 'second_opinion_none')
check(gate.decision === 'none' && /codex idle after a nudge/.test(gate.reasoning) && none?.args.tried === 'codex idle after a nudge' &&
  log.find(l => l.action === 'reviewer_failover')?.args.why === 'idle after a nudge', `no verdict logged with idle as the reason: ${JSON.stringify(none?.args)}`)

// 5. A busy reviewer (screen still moving) is left alone well past the idle limit, until the deadline.
log.length = 0
const busyV = await h.secondOpinion(asker.id, 'Ship add.js?', 'smoke', 75_000, [{ cli: 'opencode' }])
check(busyV.decision === 'none' && !log.some(l => l.action === 'reviewer_nudge' || l.action === 'reviewer_failover') && log.some(l => l.action === 'second_opinion_timeout'),
  'busy reviewer never nudged in 75 s at a 20 s idle limit; it ran to the timeout')

console.log(failed ? `RESULT: FAIL (${failed})` : 'RESULT: PASS')
h.shutdown(); server.close()
process.exit(failed ? 1 : 0)
