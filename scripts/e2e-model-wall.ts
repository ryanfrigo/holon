// End-to-end proof that one walled model does not hold a whole org, replayed from a private org's
// 12-07/08 record (6 pools_out pauses, 895 min; 860 of them after quota_reopen read Claude open).
//
//   node scripts/e2e-model-wall.ts
//
// Real Holon class, real terminals, throwaway homes. The agent CLIs are faked (HOLON_FAKE_CLIS: each
// seat runs a plain sh that prints the wall text), and the plan reads are a stub: no model is called.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
process.env.HOLON_FAKE_CLIS = '1'
process.env.SHELL = fileURLToPath(new URL('../test-support/plain-sh', import.meta.url))
const { Holon } = await import('../packages/core/src/index.ts')
type Plan = { provider: string; bars: { label: string; usedPct: number; resetsAt?: string }[]; checkedAt: string; error?: string }

const results: [string, boolean][] = []
const check = (name: string, ok: boolean) => { results.push([name, ok]); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`) }
const clockIn = (ms: number) => { const at = new Date(Date.now() + ms); at.setSeconds(0, 0); return { at, text: at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(' ', '').toLowerCase() } }

async function org(directorModel: string) {
  const home = mkdtempSync(join(tmpdir(), 'holon-model-wall-'))
  let plans: Plan[] = [{ provider: 'Claude', bars: [{ label: 'week', usedPct: 94 }], checkedAt: '' }]
  const start = () => new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null', plans: async () => plans })
  const h = start()
  h.setSettings({ privacy: 'strict', directorModel: 'opus' })   // that org today: strict, the owner set opus
  const dir = h.create({ label: 'Director', cli: 'claude', model: directorModel, grade: 3, cwd: home, lead: true })
  const eng = h.create({ label: 'Engineering', cli: 'claude', grade: 3, cwd: home, lead: true, parentId: dir.id })
  ;(h as any).directive = { text: 't', workspace: home, directorId: dir.id, goals: [], deliverables: [], status: 'running', startedAt: new Date().toISOString() }
  const wall = async (text: string, id = dir.id) => {
    await h.wait(null, id, 2000, 20000)
    await h.type(null, id, `printf '${text}\\n'`)
    await h.wait(null, id, 1000)
  }
  return { h, dir, eng, wall, start, setPlans: (p: Plan[]) => { plans = p } }
}

// 1. The Fable wall (12-07 20:33Z), with the Director still on Fable after the owner set opus (12-10).
{
  const { h, dir, eng, wall } = await org('fable')
  const reset = clockIn(3 * 3600_000)
  await wall(`You have hit your Fable limit · resets ${reset.text}`)
  await h.heal(Date.now() + 30_000, false)
  const d = h.list().find(n => n.id === dir.id)
  check('Fable wall: the Director moves to Opus (director_model_fallback fable -> opus)', !!h.recentActions().find(a => a.action === 'director_model_fallback' && (a.args as any).from === 'fable' && (a.args as any).to === 'opus') && d?.cli === 'claude' && d?.model === 'opus')
  check('Fable wall: the Claude pool stays open', ((h as any).quotaOutUntil.claude ?? 0) === 0)
  check('Fable wall: the org is not paused, Engineering still runs', h.paused === null && h.list().some(n => n.id === eng.id))
  check('Fable wall: no pools_out', !h.recentActions().some(a => a.action === 'pools_out'))
  h.shutdown()
}

// 2. A wall on the grade 3 model itself (12-08 09:23Z shape): the org pauses until the stated reset,
// then a fresh plan read with room (09:27Z) ends the pause at once.
{
  const { h, dir, eng, wall, setPlans } = await org('opus')
  const reset = clockIn(3 * 3600_000)
  await wall(`Usage limit reached · limit resets ${reset.text}`)
  const now = Date.now() + 30_000
  await h.heal(now, false)
  check('pool wall: pools_out pauses the org until the stated reset', !!h.paused && h.paused.until === reset.at.toISOString() && h.list().every(n => n.cli === 'shell'))
  setPlans([{ provider: 'Claude', bars: [{ label: 'week', usedPct: 94 }, { label: '5-hour', usedPct: 12 }], checkedAt: new Date(now + 4 * 60_000).toISOString() }])
  const reopenAt = now + 5 * 60_000
  await h.refreshPools(reopenAt)
  const acts = h.recentActions().map(a => a.action)
  check('pool wall: quota_reopen then wake then resume', acts.includes('quota_reopen') && acts.indexOf('wake') > acts.indexOf('quota_reopen') && acts.indexOf('resume') > acts.indexOf('wake'))
  check('pool wall: paused minutes held after reopen = 0 (was until the stated reset)', h.paused === null)
  check('pool wall: Director and Engineering are back', [dir.id, eng.id].every(id => h.list().some(n => n.id === id)))
  h.shutdown()
}

// 3. A reopen does not end a pause that is not about quota.
{
  const { h, setPlans } = await org('opus')
  const now = Date.now()
  h.pause('daily cap $5 reached ($6 spent today); resumes at midnight', now + 3600_000)
  ;(h as any).quotaOutUntil = { claude: now + 3600_000 }
  setPlans([{ provider: 'Claude', bars: [{ label: 'week', usedPct: 2 }], checkedAt: new Date(now).toISOString() }])
  await h.refreshPools(now)
  check('daily-cap pause: a reopen leaves it paused', h.recentActions().some(a => a.action === 'quota_reopen') && /daily cap/.test(h.paused?.reason ?? ''))
  h.shutdown()
}

const read = (provider: string, t: number): Plan => ({ provider, bars: [{ label: 'week', usedPct: 40 }], checkedAt: new Date(t).toISOString() })
const count = (h: any, action: string) => h.recentActions().filter((a: any) => a.action === action).length

// 4. The owner's Codex week resets while the org, which has no Codex seat, waits for Claude.
{
  const { h, wall, setPlans } = await org('opus')
  const reset = clockIn(3 * 3600_000), now = Date.now() + 30_000
  await wall(`Usage limit reached · limit resets ${reset.text}`)
  await h.heal(now, false)
  ;(h as any).quotaOutUntil.codex = now + 3600_000
  setPlans([{ provider: 'Claude', bars: [{ label: '5-hour', usedPct: 100, resetsAt: reset.at.toISOString() }], checkedAt: new Date(now + 4 * 60_000).toISOString() }, read('Codex', now + 4 * 60_000)])
  await h.refreshPools(now + 5 * 60_000)
  check('unrelated pool: Codex reopens, the pause for Claude holds', count(h, 'quota_reopen') === 1 && h.paused?.until === reset.at.toISOString())
  h.shutdown()
}

// 5. A report on Fable walls (that org's design agent: Fable, grade 2), the Director has quota.
{
  const { h, dir, eng, wall } = await org('opus')
  const pixel = h.create({ label: 'Design Pixel', cli: 'claude', model: 'fable', grade: 2, cwd: h.opts.home, parentId: dir.id })
  await wall(`You have hit your Fable limit · resets ${clockIn(3 * 3600_000).text}`, pixel.id)
  await h.heal(Date.now() + 30_000, false)
  const p = h.list().find(n => n.id === pixel.id)
  check('report on Fable: it moves to Sonnet at its own grade', p?.model === 'sonnet' && p?.grade === 2)
  check('report on Fable: pool open, no pause, every seat up', ((h as any).quotaOutUntil.claude ?? 0) === 0 && h.paused === null && count(h, 'pools_out') === 0 && [dir.id, eng.id].every(id => h.list().some(n => n.id === id)))
  h.shutdown()
}

// 6. The plan bars never show the wall: one early resume, then the pause holds until the stated reset.
{
  const { h, wall, setPlans } = await org('opus')
  const reset = clockIn(3 * 3600_000), t0 = Date.now() + 30_000
  const paused: boolean[] = []
  for (let round = 0; round < 3; round++) {
    const now = t0 + round * 25 * 60_000
    if (!h.paused) { await wall(`You have hit your Opus limit · resets ${reset.text}`); await h.heal(now, false) }
    setPlans([read('Claude', now + 4 * 60_000)])
    await h.refreshPools(now + 5 * 60_000)
    paused.push(h.paused !== null)
  }
  check('wall the bars miss: 3 rounds give 2 pauses and 1 resume, not a loop', count(h, 'pause') === 2 && count(h, 'resume') === 1 && paused.join() === 'false,true,true')
  check('wall the bars miss: the org comes back at the stated reset', await h.wake(reset.at.getTime() + 1000) > 0 && h.paused === null)
  h.shutdown()
}

// 7. The daemon restarts during the pause, then a fresh read shows room.
{
  const { h, dir, eng, wall, start, setPlans } = await org('opus')
  const now = Date.now() + 30_000
  await wall(`Usage limit reached · limit resets ${clockIn(3 * 3600_000).text}`)
  await h.heal(now, false)
  h.shutdown()
  const h2 = start()
  await h2.restore()
  const held = h2.paused !== null && h2.list().length === 0
  setPlans([read('Claude', now + 4 * 60_000)])
  await h2.refreshPools(now + 5 * 60_000)
  check('restart in the pause: still paused after the restart, then a reopen ends it', held && h2.paused === null && [dir.id, eng.id].every(id => h2.list().some(n => n.id === id)))
  h2.shutdown()
}

const ok = results.every(([, r]) => r)
console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL')
process.exit(ok ? 0 : 1)
