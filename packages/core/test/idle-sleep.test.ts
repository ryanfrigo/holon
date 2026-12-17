import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'
import { DEFAULT_SETTINGS } from '../src/org.ts'
import { seen } from '../../../test-support/seen.ts'

const MIN = 60_000
let home: string, h: Holon
beforeEach(() => {
  process.env.HOLON_FAKE_CLIS = '1'
  home = mkdtempSync(join(tmpdir(), 'holon-'))
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null' })
})
afterEach(() => { vi.useRealTimers(); h.shutdown() })

// Only Date is faked, so the shell timers still run. A seat counts as running for a real second
// after its last output, so wait for the prompt and for quiet before the clock moves.
const settled = async (id: string) => {
  await seen(h, id, /\S/)
  await vi.waitFor(() => expect(h.list().find(n => n.id === id)?.state).toBe('quiet'), { timeout: 20_000, interval: 50 })
}
const advance = (min: number) => { vi.setSystemTime(Date.now() + min * MIN) }
// The daemon calls the jobs once a minute; a sleep is one call after a long gap.
const tick = (job: () => string[], minutes: number) => {
  const out: string[] = []
  for (let i = 0; i < minutes; i++) { advance(1); out.push(...job()) }
  return out
}

const setup = async () => {
  const dir = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
  ;(h as any).directive = { text: 't', workspace: home, directorId: dir.id, goals: ['g1'], deliverables: [], status: 'running', startedAt: '', shape: 'hierarchy', template: 'departments', autoscaleMin: 20 }
  return dir
}

describe('time the Mac slept is not seat idle time', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }) })

  it('autoscale: a helper idle 5 minutes keeps its seat after a 20 minute sleep, and retires after 20 real idle minutes', async () => {
    const dir = await setup()
    const helper = h.create({ label: 'Helper', cli: 'shell', cwd: home, parentId: dir.id })
    await settled(helper.id)
    expect(tick(() => h.autoscale(), 5)).toEqual([])
    advance(20)                                     // the Mac sleeps
    expect(h.autoscale()).toEqual([])               // first tick after the wake
    expect(tick(() => h.autoscale(), 14)).toEqual([])   // 19 real idle minutes in all
    expect(tick(() => h.autoscale(), 2)).toEqual([helper.id])
  })

  it('bench: a department head idle 5 minutes keeps its seat after a 20 minute sleep, and is benched after the idle limit', async () => {
    const dir = await setup()
    h.setSettings({ headIdleMin: 10, departments: DEFAULT_SETTINGS.departments.map(d => ({ ...d, grade: 1 })) })
    const qa = await h.openDepartment(dir.id, 'QA')
    await settled(qa.id)
    expect(tick(() => h.bench(), 5)).toEqual([])
    advance(20)
    expect(h.bench()).toEqual([])
    expect(tick(() => h.bench(), 3)).toEqual([])    // 8 real idle minutes
    expect(tick(() => h.bench(), 3)).toEqual([qa.id])
  })
})
