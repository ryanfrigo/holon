import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'

let home: string
let h: Holon
beforeEach(() => {
  process.env.HOLON_FAKE_CLIS = '1'
  home = mkdtempSync(join(tmpdir(), 'holon-'))
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null' })
})
afterEach(() => h.shutdown())

const org = () => {
  const dir = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
  ;(h as any).directive = {
    text: 'grow', workspace: home, directorId: dir.id, goals: ['ship the API', 'cut checkout errors'],
    deliverables: [], status: 'running', startedAt: new Date().toISOString(), heartbeatMin: 10,
  }
  return dir
}
const spawn = (d: string, label: string, why?: string, extra: object = {}) =>
  h.spawn(d, { label, cli: 'claude', cwd: home, grade: 2, why, ...extra })

describe('spawn names its goal', () => {
  it('refuses a paid spawn with no goal, or an out-of-range one, and lists the goals', () => {
    const d = org()
    expect(() => spawn(d.id, 'a', 'subtle auth code')).toThrow(/G<n>.*Goals: G1 ship the API; G2 cut checkout errors/)
    expect(() => spawn(d.id, 'a')).toThrow(/free first/)   // no reason at all is caught by free-first
    expect(() => spawn(d.id, 'a', 'G3: nope')).toThrow(/G3 but the directive has 2 goal.*G2 cut checkout errors/)
  })

  it('accepts G<n>, G0 and "no goal:", and stores the goal on the node and in the log', () => {
    const d = org()
    expect((h as any).nodes.get(spawn(d.id, 'a', 'G2: cut checkout errors').id).info.goal).toBe(2)
    expect((h as any).nodes.get(spawn(d.id, 'b', 'G0: docs').id).info.goal).toBe(0)
    expect((h as any).nodes.get(spawn(d.id, 'c', 'No goal: tidy').id).info.goal).toBe(0)
    expect(h.recentActions().find(a => a.action === 'spawn' && a.args.label === 'a')!.args.goal).toBe(2)
  })

  it('does not block free work, the human, or an org with no goals yet', () => {
    const d = org()
    expect(h.spawn(d.id, { label: 'free', cli: 'claude', cwd: home, grade: 0 }).cli).toBe('opencode')
    expect(() => h.spawn(d.id, { label: 'free2', cli: 'claude', cwd: home, grade: 0, why: 'G9: x' })).toThrow(/2 goal/)
    expect(h.spawn(null, { label: 'mine', cli: 'claude', cwd: home, grade: 2 }).grade).toBe(2)
    ;(h as any).directive.goals = []
    expect(spawn(d.id, 'early', 'setting up').label).toBe('early')
  })
})

describe('seat-minutes per goal', () => {
  it('children inherit their lead goal; the heartbeat flags more than 25% on no goal', () => {
    const d = org()
    const lead = spawn(d.id, 'Lead', 'G1: ship the API', { lead: true })
    const kid = h.spawn(lead.id, { label: 'Kid', cli: 'claude', cwd: home, grade: 0 })
    const side = spawn(d.id, 'Audit', 'no goal: security lows')
    const running = new Set([lead.id, kid.id, side.id])
    const orig = h.list.bind(h)
    h.list = () => orig().map(n => running.has(n.id) ? { ...n, state: 'running' as const } : n)
    h.tick(60_000 * 10)
    const m = h.goalMinutes()
    expect(m.byGoal.G1).toBeCloseTo(20)   // lead + kid
    expect(m.noGoal.Audit).toBeCloseTo(10)
    expect(h.goalNote()).toMatch(/33% of seat-minutes \(10 of 30\) went to work tied to no goal: Audit \(10\)\. Put capacity on the goals\./)
  })

  it('does not count the automatic Needle Review as capacity the org put on no goal', () => {
    org()
    const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString()
    ;(h as any).directive.seatMin = { [hour]: { '-:Needle Review': 7 } }
    expect(h.goalNote()).toBe('')
    ;(h as any).directive.seatMin = { [hour]: { G1: 60, '-:Needle Review': 40, '-:Audit': 20 } }
    expect(h.goalNote()).toBe('')   // 20 of 80 is 25%, without the review's 40
  })

  it('stays quiet at or under 25%, outside 24h, and when there are no goals', () => {
    const d = org()
    const hour = (ago: number) => new Date(Math.floor((Date.now() - ago) / 3_600_000) * 3_600_000).toISOString()
    ;(h as any).directive.seatMin = { [hour(0)]: { G1: 75, '-:x': 25 }, [hour(30 * 3_600_000)]: { '-:old': 900 } }
    expect(h.goalNote()).toBe('')
    ;(h as any).directive.seatMin[hour(0)]['-:x'] = 26
    expect(h.goalNote()).toMatch(/26% .*\(26 of 101\).*x \(26\)/)
    ;(h as any).directive.goals = []
    expect(h.goalNote()).toBe('')
    void d
  })
})

it('hiddenAskNote speaks when updates ask the owner and no ask is open', () => {
  const h = new Holon({ home: mkdtempSync(join(tmpdir(), 'holon-')), socketPath: join(tmpdir(), `h-${process.pid}-${Date.now()}.sock`), mcpEntry: '/dev/null' })
  const say = (text: string) => (h as any).log('dir', null, 'update', { text })
  try {
    say('Merged 77b7e83 on holon/org.')
    say('All projects now shows "Waiting on you", a list of every open ask.')   // names a page, asks nothing
    say('Both asks now show on Waiting on you.')                                  // names the page unquoted
    expect(h.hiddenAskNote()).toBe('')
    say('The Stripe link is waiting on you.')
    expect(h.hiddenAskNote()).toMatch(/Stripe link/)
    say('I still need your answer on item 39.')
    expect(h.hiddenAskNote()).toMatch(/2 updates in 24h ask the owner.*item 39/)
    expect(h.hiddenAskNote(Date.now() + 25 * 3600_000)).toBe('')   // old news
    ;(h as any).escalations.set('esc-b', { id: 'esc-b', from: 'holon', to: null, message: 'Plug in', kind: 'need', status: 'open', ts: '' })
    expect(h.hiddenAskNote()).toMatch(/item 39/)                   // Holon's own ask is not the org's question
    ;(h as any).escalations.set('esc-a', { id: 'esc-a', from: 'dir', to: null, message: 'q', kind: 'need', status: 'open', ts: '' })
    expect(h.hiddenAskNote()).toBe('')
  } finally { h.shutdown() }
})

it('hiddenAskNote drops an update whose named asks the owner has answered', () => {
  const h = new Holon({ home: mkdtempSync(join(tmpdir(), 'holon-')), socketPath: join(tmpdir(), `h-${process.pid}-${Date.now()}.sock`), mcpEntry: '/dev/null' })
  try {
    ;(h as any).log('dir', null, 'update', { text: 'The week burns fast. esc-987f still waits for your answer.' })
    ;(h as any).escalations.set('esc-987f', { id: 'esc-987f', from: 'dir', to: null, message: 'q', kind: 'need', status: 'open', ts: '' })
    expect(h.hiddenAskNote()).toBe('')                       // the ask is open, so the note stays quiet anyway
    ;(h as any).escalations.get('esc-987f').status = 'answered'
    expect(h.hiddenAskNote()).toBe('')                       // answered: the update asks nothing now
    ;(h as any).log('dir', null, 'update', { text: 'I still need your answer on item 39.' })
    expect(h.hiddenAskNote()).toMatch(/1 update in 24h.*item 39/)
  } finally { h.shutdown() }
})

describe('idle heartbeat names the goals no ask blocks', () => {
  const beatText = () => {
    const d = org()
    ;(h as any).directive.goals = ['a', 'b', 'c', 'd']
    const sent: string[] = []
    ;(h as any).entry(d.id).term.type = async (m: string) => { sent.push(m) }
    const orig = h.list.bind(h)
    h.list = () => orig().map(n => ({ ...n, state: 'quiet' as const }))
    const t0 = Date.now()
    h.beat(t0)
    expect(h.beat(t0 + 3_600_000)).toBe(true)
    return sent.join('\n')
  }
  const ask = (id: string, blocks: string) =>
    (h as any).escalations.set(id, { id, from: 'dir', to: null, message: 'q', kind: 'need', status: 'open', ts: '', blocks })

  it('lists the unblocked goals', () => {
    ask('e1', 'G2 outside builders 0 of 5')
    ask('e2', 'g4 revenue')
    expect(beatText()).toMatch(/No open ask blocks G1, G3: staff one of them now\. If one is already met, .*set_goals/)
  })

  it('does not mistake G1 for G10 and keeps the old text when every goal is blocked', () => {
    ask('e1', 'G1, G2 and G3')
    ask('e2', 'G4')
    expect(beatText()).not.toMatch(/unmet goals/)   // two asks name all four goals: nothing to staff
  })

  it('an ask that blocks "none" is mapped; Holon\'s own ask is not unmapped', () => {
    ask('e1', 'G2')
    ;(h as any).escalations.set('e2', { id: 'e2', from: 'dir', to: null, message: 'q', kind: 'need', status: 'open', ts: '', blocks: 'none' })
    ;(h as any).escalations.set('e3', { id: 'e3', from: 'holon', to: null, message: 'Plug in', kind: 'need', status: 'open', ts: '' })
    const t = beatText()
    expect(t).toMatch(/No open ask blocks G1, G3, G4: staff one of them now\./)
    expect(t).not.toMatch(/does not say which goals/)
    expect(t).toMatch(/e2 blocks no named goal/)
    expect(t).not.toMatch(/blocks: none/)
  })

  it('keeps the old staffing text and flags an ask that names no goals', () => {
    ask('e1', 'G2')
    ;(h as any).escalations.set('esc-x', { id: 'esc-x', from: 'dir', to: null, message: 'q', kind: 'need', status: 'open', ts: '', blocks: null })
    const t = beatText()
    expect(t).not.toMatch(/No open ask blocks/)
    expect(t).toMatch(/Staff the most valuable goal the human does not block\. esc-x does not say which goals it blocks; treat those goals as unknown\./)
  })
})

it('hiddenAskNote under autopilot says to escalate only an owner-only class, and to decide the rest', () => {
  const d = org()
  ;(h as any).directive.autopilot = true
  ;(h as any).log(d.id, null, 'update', { text: 'The /privacy line is waiting on you.' })
  expect(h.hiddenAskNote()).toMatch(/If you still need it and it is owner-only, escalate one decision now, with blocks, a recommendation, ownerClass and notCovered.*If not, decide it and stop asking\.$/)
})

describe('ownerCardNote', () => {
  const card = (id: string, title: string, status = 'open') =>
    ((h as any).directive.tasks ??= []).push({ id, title, detail: '', by: 'x', status, ts: '' })

  it('names open cards that ask the owner, by prefix or APPROVE', () => {
    org()
    card('t-e60e', 'Owner: close bug issues #96, #97, #102 (fixes on main). APPROVE = I post and close')
    expect(h.ownerCardNote()).toBe('\nCard t-e60e asks the owner, but the owner sees only escalations. Escalate it with blocks and a recommendation, then close the card.')
    card('t-2', 'Ryan: pick a name')
    card('t-3', 'Human: sign')
    card('t-4', 'Ship it, APPROVE to merge')
    expect(h.ownerCardNote()).toMatch(/^\nCards t-e60e, t-2, t-3, t-4 ask the owner/)
  })

  it('under autopilot it says to escalate only an owner-only class, and to decide the rest', () => {
    org()
    ;(h as any).directive.autopilot = true
    card('t-1', 'Owner: pick the /privacy line')
    expect(h.ownerCardNote()).toBe('\nCard t-1 asks the owner, but the owner sees only escalations. If it is owner-only, escalate it with blocks, a recommendation, ownerClass and notCovered; if not, decide it. Then close the card.')
  })

  it('ignores done cards, ordinary titles, and an org with no directive', () => {
    expect(h.ownerCardNote()).toBe('')
    org()
    card('t-1', 'Owner: x', 'done')
    card('t-2', 'Fix the owner flow')
    card('t-3', 'Approve nothing')
    expect(h.ownerCardNote()).toBe('')
  })

  it('is appended to the heartbeat', () => {
    const d = org()
    card('t-9', 'Owner: decide')
    const sent: string[] = []
    ;(h as any).entry(d.id).term.type = async (m: string) => { sent.push(m) }
    const orig = h.list.bind(h)
    h.list = () => orig().map(n => ({ ...n, state: 'quiet' as const }))
    const t0 = Date.now()
    h.beat(t0)
    h.beat(t0 + 3_600_000)
    expect(sent.join('\n')).toMatch(/Card t-9 asks the owner/)
  })
})

it('pushNote names a refused push until the remote has the commit', () => {
  const ws = mkdtempSync(join(tmpdir(), 'push-'))
  const git = (...a: string[]) => execFileSync('git', ['-C', ws, ...a], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main'); writeFileSync(join(ws, 'a'), 'a'); git('add', 'a'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'a')
  const tip = git('rev-parse', 'HEAD')
  ;(h as any).directive = { workspace: ws, pushTo: 'origin', deployBranch: 'main', goals: [] }
  expect(h.pushNote()).toBe('')
  ;(h as any).pushTried = { tip, at: Date.now(), why: 'secret scan: x.py:12' }
  expect(h.pushNote()).toBe(`\nThe push of main ${tip.slice(0, 7)} to origin failed: secret scan: x.py:12. No new commit reaches origin until you fix it.`)
  git('update-ref', 'refs/remotes/origin/main', tip)
  expect(h.pushNote()).toBe('')
})
