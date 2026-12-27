import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../src/watcher.ts', async orig => ({
  ...(await orig<typeof import('../src/watcher.ts')>()),
  classify: vi.fn(async () => ({ issue: 'model:odd-wall', summary: 'it is walled', notify: 'it is walled' })),
}))
const { Holon } = await import('../src/holon.ts')
const { Kb } = await import('../src/kb.ts')

let home: string
let h: InstanceType<typeof Holon>
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'holon-'))
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null' })
})
afterEach(() => h.shutdown())

it('a classifier-only finding logs the redacted last screen lines, so a rule can be written from them', async () => {
  const fakeKey = 'sk-' + 'a'.repeat(30)
  const eng = h.create({ label: 'Eng', cli: 'opencode', cwd: home, grade: 0 })
  await h.wait(null, eng.id, 2000, 20000)
  await h.type(null, eng.id, `printf 'error: Go quota wall for ${fakeKey}\\n'`)
  await h.wait(null, eng.id, 1000)
  await h.heal(Date.now() + 11 * 60_000, true)
  const heal = h.recentActions().find(a => a.action === 'heal' && a.target === eng.id)!
  expect(heal.args.issue).toBe('model:odd-wall')
  expect(String(heal.args.screen)).toMatch(/Go quota wall/)
  expect(String(heal.args.screen).length).toBeLessThanOrEqual(1500)
  const onDisk = readFileSync(join(home, 'actions.jsonl'), 'utf8')
  expect(onDisk).toMatch(/Go quota wall/)
  expect(onDisk).not.toContain(fakeKey)
}, 30_000)

it('a classifier finding stays out of the KB; old ones are hidden from search but open by path', async () => {
  const kb = (h as any).kb = new Kb(join(home, 'kb-test'))
  const eng = h.create({ label: 'Eng', cli: 'opencode', cwd: home, grade: 0 })
  await h.wait(null, eng.id, 2000, 20000)
  await h.type(null, eng.id, `printf 'error: odd wall\\n'`)
  await h.wait(null, eng.id, 1000)
  await h.heal(Date.now() + 11 * 60_000, true)
  expect(h.recentActions().some(a => a.action === 'heal' && a.args.issue === 'model:odd-wall')).toBe(true)
  expect(kb.all()).toEqual([])

  const old = kb.write('lesson', 'Watcher: model:odd-wall', 'steerable text', 'watcher')
  const rule = kb.write('lesson', 'Watcher: hook-hang', 'steerable text', 'watcher')
  expect(kb.search('steerable').map((e: { path: string }) => e.path)).toEqual([rule])
  expect(kb.stats().lesson).toBe(1)
  expect(kb.read(old).body).toMatch(/steerable/)
}, 30_000)

it('a classifier finding on a top-level seat stays out of the owner updates', async () => {
  ;(h as any).directive = { text: 'd', goals: [], updates: [] }
  const eng = h.create({ label: 'Eng', cli: 'opencode', cwd: home, grade: 0 })
  await h.wait(null, eng.id, 2000, 20000)
  await h.type(null, eng.id, `printf 'error: odd wall\\n'`)
  await h.wait(null, eng.id, 1000)
  await h.heal(Date.now() + 11 * 60_000, true)
  expect(h.recentActions().some(a => a.action === 'heal' && a.args.issue === 'model:odd-wall')).toBe(true)
  expect((h as any).directive.updates).toEqual([])
}, 30_000)

it('a Holon-closed ask is not saved as the owner; an ask from a closed seat closes, an ask to the owner stays', async () => {
  const kb = (h as any).kb = new Kb(join(home, 'kb-test'))
  const add = (id: string, from: string, to: string | null) => (h as any).escalations.set(id, { id, from, to, message: 'm', ts: new Date().toISOString(), status: 'open' })
  add('a', 'holon', null)
  ;(h as any).awake.d.clearAsk('a', 'plugged in')
  expect((h as any).escalations.get('a').status).toBe('answered')
  expect((h as any).escalations.get('a').answeredBy).toBe('holon')
  expect(kb.all()).toEqual([])

  const lead = h.create({ label: 'Lead', cli: 'shell', cwd: home })
  const seat = h.create({ label: 'Seat', cli: 'shell', cwd: home, parentId: lead.id })
  add('b', seat.id, lead.id)
  add('c', seat.id, null)
  h.kill(seat.id)
  expect((h as any).escalations.get('b').status).toBe('answered')
  expect((h as any).escalations.get('c').status).toBe('open')

  const report = h.create({ label: 'Report', cli: 'opencode', cwd: home, parentId: lead.id })
  const other = h.create({ label: 'Other', cli: 'shell', cwd: home, parentId: lead.id })
  add('d', report.id, lead.id)
  h.pause('test')
  h.kill(other.id)
  expect((h as any).escalations.get('d').status).toBe('open')
}, 30_000)
