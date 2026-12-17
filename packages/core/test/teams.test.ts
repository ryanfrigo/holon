import { describe, expect, it } from 'vitest'
import { nextDutyAt, teams, type TeamAction, type TeamSeat } from '../src/teams.ts'

const at = (h: number, m = 0, d = 5) => new Date(2026, 11, d, h, m).getTime()
const iso = (h: number, m = 0, d = 5) => new Date(at(h, m, d)).toISOString()
const act = (ts: string, caller: string | null, target: string | null, action: string, args: Record<string, unknown> = {}): TeamAction => ({ ts, caller, target, action, args })
const seat = (p: Partial<TeamSeat> & { id: string }): TeamSeat => ({ label: p.id, parentId: 'dir', state: 'quiet', ...p })

const departments = [
  { dept: 'Sales', charter: 'dealers', duty: 'send', at: '07:30' },
  { dept: 'Product', charter: 'what we build', duty: 'pick', everyMin: 120 },
  { dept: 'Design', charter: 'looks', duty: 'audit', everyMin: 2880 },
  { dept: 'Engineering', charter: 'code' },
]

describe('the org by team', () => {
  const seats = [
    seat({ id: 'dir', label: 'Director', parentId: null }),
    seat({ id: 'sales-2', label: 'Sales', dept: 'Sales', state: 'quiet', status: 'Batch sent: 5 stores', createdAt: iso(9) }),
    seat({ id: 'product-1', label: 'Product', dept: 'Product', state: 'quiet', status: 'Spec ready', createdAt: iso(8) }),
    seat({ id: 'rpk-9', label: 'rpk-metric', parentId: 'product-1', state: 'running', headline: 'editing daily_review.py' }),
  ]
  const actions = [
    act(iso(23, 0, 4), 'sales-1', null, 'message', { text: 'yesterday' }),
    act(iso(7, 30), null, 'sales-1', 'duty', { dept: 'Sales' }),
    act(iso(7, 31), 'sales-1', null, 'message', { text: 'Starting the batch' }),
    act(iso(7, 40), 'sales-1', 'sales-1', 'read_screen', {}),
    act(iso(8, 5), null, 'sales-1', 'benched', { dept: 'Sales', label: 'Sales' }),
    act(iso(9, 0), null, 'sales-2', 'wake_head', { dept: 'Sales', why: 'a message' }),
    act(iso(9, 5), 'sales-2', null, 'kb_write', { kind: 'fact', title: 'Report Sales 2026-12-05' }),
    act(iso(8, 10), 'product-1', 'rpk-9', 'spawn', { label: 'rpk-metric', why: 'G1: add the number' }),
    act(iso(8, 40), 'rpk-9', null, 'merged', { commit: 'abc1234' }),
    act(iso(8, 41), 'dir', null, 'update', { text: 'not a team' }),
  ]
  const t = teams({ departments, seats, actions, benched: { Design: { id: 'design-1', at: iso(6), status: 'Audit filed: 3 fixes' } }, dutyAt: { Sales: iso(7, 30) }, now: at(10) })
  const by = (d: string) => t.find(x => x.dept === d)!

  it('says what each team is doing: working when anyone under it is, on call when its head is closed', () => {
    expect(by('Product')).toMatchObject({ state: 'working', now: 'Spec ready' })
    expect(by('Product').builders.map(b => b.id)).toEqual(['rpk-9'])
    expect(by('Sales')).toMatchObject({ state: 'idle', now: 'Batch sent: 5 stores' })
    expect(by('Design')).toMatchObject({ state: 'on call', now: 'Audit filed: 3 fixes' })
    expect(by('Engineering')).toMatchObject({ state: 'not opened', now: '', nextDuty: null })
  })

  it("lists today's work per team, across a head that was closed and woken, and leaves out the noise", () => {
    const sales = by('Sales').events.map(e => e.text)
    expect(sales).toEqual(['wrote fact: Report Sales 2026-12-05', 'woken for a message', 'closed while idle', 'message: Starting the batch', 'standing duty started'])
    expect(by('Sales').counts).toMatchObject({ messages: 1, notes: 1 })
    // A builder's merge counts for the team that started it.
    expect(by('Product').events.map(e => e.text)).toEqual(['merged abc1234', 'started rpk-metric: G1: add the number'])
    expect(by('Product').events[0]).toMatchObject({ who: 'rpk-metric', kind: 'ship' })
    expect(by('Product').counts).toMatchObject({ merged: 1, builders: 1 })
    expect(t.flatMap(x => x.events).some(e => /not a team|yesterday/.test(e.text))).toBe(false)
  })

  it('knows when each duty runs next', () => {
    expect(by('Sales')).toMatchObject({ nextDuty: at(7, 30, 6), dutyDue: false })       // ran today: tomorrow
    expect(by('Product')).toMatchObject({ nextDuty: at(10), dutyDue: true })             // every 2 h from 08:00
    expect(by('Design')).toMatchObject({ nextDuty: at(6, 0, 7), dutyDue: false })        // every 2 days from its close
    expect(nextDutyAt({ dept: 'B', charter: '', duty: 'memo', at: '17:00' }, at(9), at(10))).toEqual({ at: at(17), due: false })
    expect(nextDutyAt({ dept: 'B', charter: '', duty: 'memo', at: '17:00' }, at(9), at(17, 5))).toEqual({ at: at(17), due: true })
    expect(nextDutyAt({ dept: 'B', charter: '' }, 0, at(10))).toBeNull()
  })
})
