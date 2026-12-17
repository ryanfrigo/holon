import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'

// Under autopilot the owner only takes what the org may never decide: an ask must name the
// owner-only class and say in one line why the org's own rules do not cover it.
let home: string
let h: Holon
let dir: { id: string }
const autopilot = (on: boolean) => {
  ;(h as any).directive = { text: 't', workspace: home, directorId: dir.id, goals: [], deliverables: [], status: 'running', startedAt: '', autopilot: on }
}
beforeEach(() => {
  process.env.HOLON_FAKE_CLIS = '1'
  home = mkdtempSync(join(tmpdir(), 'holon-'))
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null' })
  dir = h.create({ label: 'Director', cli: 'shell', cwd: home })
  autopilot(true)
})
afterEach(() => h.shutdown())

it('a need with no owner-only class is refused, names the classes, and posts nothing', async () => {
  const refused = h.escalate(dir.id, 'Dealer button at $79?', 1000, 'need', { blocks: 'G2 dealers 0 of 5' })
  await expect(refused).rejects.toThrow(/owner-only class/)
  await expect(refused).rejects.toThrow(/money.*new-mail.*secret.*delete.*identity.*directive.*owner-access/s)
  await expect(refused).rejects.toThrow(/decide it under your rules.*CULTURE\.md.*Security/s)
  await expect(refused).rejects.toThrow(/stay owner-only/)
  expect(h.listEscalations()).toEqual([])
})

it('class "other" is refused like no class', async () => {
  await expect(h.escalate(dir.id, 'Which privacy line?', 1000, 'need', { blocks: 'none', ownerClass: 'other', notCovered: 'no rule on copy' }))
    .rejects.toThrow(/owner-only class/)
  expect(h.listEscalations()).toEqual([])
})

it('a class with no line on why the rules do not cover it is refused', async () => {
  await expect(h.escalate(dir.id, 'Live Stripe key', 1000, 'need', { blocks: 'none', ownerClass: 'secret' }))
    .rejects.toThrow(/why .*CULTURE\.md.* do not cover/)
  await expect(h.escalate(dir.id, 'Live Stripe key', 1000, 'need', { blocks: 'none', ownerClass: 'secret', notCovered: '   ' }))
    .rejects.toThrow(/why .*CULTURE\.md.* do not cover/)
  expect(h.listEscalations()).toEqual([])
})

it('an owner-only class with its line reaches the owner, and the class is recorded on the escalation', async () => {
  const out = await h.escalate(dir.id, 'Need the live Stripe key', 1000, 'need',
    { blocks: 'G3 paid 0', ownerClass: 'secret', notCovered: 'rule 4 lets me rotate keys, not create a live one' })
  expect(out).toMatch(/^Asked the human/)
  expect(h.listEscalations()[0]).toMatchObject({ to: null, kind: 'need', status: 'open', ownerClass: 'secret',
    notCovered: 'rule 4 lets me rotate keys, not create a live one' })
})

it('without autopilot, and for a report asking its lead, nothing changes', async () => {
  const rep = h.spawn(dir.id, { label: 'Rep', cli: 'shell', cwd: home })
  void h.escalate(rep.id, 'Price at $79?', 1000, 'need', { blocks: 'none' })
  expect(h.listEscalations().some(e => e.from === rep.id && e.to === dir.id)).toBe(true)
  autopilot(false)
  void h.escalate(dir.id, 'Price at $79?', 1000, 'need', { blocks: 'none' })
  expect(h.listEscalations().some(e => e.from === dir.id && e.to === null)).toBe(true)
})
