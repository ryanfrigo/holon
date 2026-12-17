import { expect, it } from 'vitest'
import type { Task } from '../src/modes.ts'
import { AUDITOR_BRIEF, newTask, PEER_BRIEF, PEER_CLIS, REVIEWER_NOTE } from '../src/modes.ts'
import { LIMITS } from '../src/limits.ts'

it('newTask makes an open task with hex id and an ISO timestamp', () => {
  const t: Task = newTask('alice', 'Ship it', 'with tests')
  expect(t.id).toMatch(/^t-[0-9a-f]{4}$/)
  expect(t.title).toBe('Ship it')
  expect(t.detail).toBe('with tests')
  expect(t.by).toBe('alice')
  expect(t.status).toBe('open')
  expect(new Date(t.ts).toISOString()).toBe(t.ts)
  expect(t.owner).toBeUndefined()
})

it('PEER_CLIS lists the three peer clis', () => {
  expect(PEER_CLIS).toEqual(['claude', 'codex', 'opencode'])
})

it('PEER_BRIEF carries the directive, workspace, peers and report cap', () => {
  const brief = PEER_BRIEF('Grow signups', '/ws/org', 'peer-a', 'peer-b and peer-c')
  expect(brief).toContain('You are peer-a, one of the peers')
  expect(brief).toContain('peer-b and peer-c')
  expect(brief).toContain('"Grow signups"')
  expect(brief).toContain('Workspace: /ws/org')
  expect(brief).toContain(`At most ${LIMITS.maxReports} helpers each.`)
})

it('REVIEWER_NOTE steers the role away from building', () => {
  expect(REVIEWER_NOTE).toContain('reviewer, not builder')
  expect(REVIEWER_NOTE).toContain('vote on every proposal')
})

it('AUDITOR_BRIEF carries the directive and workspace', () => {
  const brief = AUDITOR_BRIEF('Fix the build', '/ws/audit')
  expect(brief).toContain('You are the Auditor')
  expect(brief).toContain('"Fix the build"')
  expect(brief).toContain('Workspace: /ws/audit')
  expect(brief).toContain('VERIFIED, FALSE or')
})
