import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'
import { Terminal } from '../src/terminal.ts'
import { launchFor } from '../src/adapters.ts'
import { DEFAULT_SETTINGS, mergeSettings, needsCodex } from '../src/org.ts'

// 2026-12-08, one org: 118 of 121 merges ran no test, 28 merges reached main against 8 through the
// merge tool, and a rule that asked for a Codex approve was kept by memory alone.

let home: string
let h: Holon
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'holon-'))
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null' })
})
afterEach(() => { vi.restoreAllMocks(); h.shutdown() })

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' })

// A repo, a Director, a lead and a builder whose branch touches lib/paywall.ts. No departments.
const paywallRepo = () => {
  const repo = join(home, 'repo')
  mkdirSync(repo); git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 't')
  writeFileSync(join(repo, 'README'), 'x\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init')
  const dir = h.create({ label: 'Director', cli: 'shell', cwd: repo, lead: true })
  ;(h as any).directive = { text: 't', workspace: repo, directorId: dir.id, goals: ['g1'], deliverables: [], status: 'running', startedAt: '', shape: 'hierarchy', template: 'departments' }
  ;(h as any).openKb(repo)
  ;(h as any).clearStartup = async () => {}
  h.reviewPollMs = 50
  h.setSettings({ departments: [], codexGate: ['(^|/)lib/paywall', 'stripe'] })
  const eng = h.spawn(dir.id, { label: 'Eng', cli: 'claude', cwd: repo, lead: true, grade: 2, why: 'G1: test' })
  const b = h.spawn(eng.id, { label: 'Builder', cli: 'claude', cwd: repo, grade: 2, worktree: true, why: 'G1: test' })
  mkdirSync(join(b.cwd, 'lib')); writeFileSync(join(b.cwd, 'lib', 'paywall.ts'), 'export {}\n')
  git(b.cwd, 'add', '.'); git(b.cwd, 'commit', '-qm', 'paywall')
  return { repo, dir, eng, b }
}

// Answers the open review as its reviewer.
const answer = async (decision: 'approve' | 'revise') => {
  await vi.waitFor(() => expect(h.list().some(n => n.label.startsWith('Reviewer'))).toBe(true))
  const r = h.list().find(n => n.label.startsWith('Reviewer'))!
  h.verdict(r.id, r.label.split(' ')[1], decision, 'read the diff')
  return r
}

describe('the Codex gate (settings.codexGate)', () => {
  it('keeps only patterns that compile, and matches changed files without case', () => {
    expect(mergeSettings(DEFAULT_SETTINGS, { codexGate: ['stripe', '(', '', 'lib/paywall'] }).codexGate).toEqual(['stripe', 'lib/paywall'])
    expect(DEFAULT_SETTINGS.codexGate).toEqual([])
    expect(needsCodex(['app/api/Stripe-webhook/route.ts'], ['stripe'])).toBe(true)
    expect(needsCodex(['app/page.tsx'], ['stripe'])).toBe(false)
    expect(needsCodex(['lib/paywall.ts'], [])).toBe(false)
  })

  it('holds a branch on a gated path, says how to clear it, and lands it on a Codex approve of that commit', async () => {
    const { repo, dir, eng, b } = paywallRepo()
    const held = await h.mergeReport(eng.id, b.id)
    expect(held.merged).toBe(false)
    expect(held.reason).toMatch(/Codex/)
    expect(held.reason).toContain(`report "${b.id}"`)
    expect(existsSync(join(repo, 'lib', 'paywall.ts'))).toBe(false)

    // A revise clears nothing.
    const first = h.secondOpinion(dir.id, 'Merge the paywall fix?', 'suite green', undefined, [{ cli: 'codex' }], b.id)
    await answer('revise')
    expect((await first).decision).toBe('revise')
    expect((await h.mergeReport(eng.id, b.id)).merged).toBe(false)

    // An approve lands the branch that waited, with no second merge_report.
    const second = h.secondOpinion(dir.id, 'Merge the paywall fix?', 'suite green', undefined, [{ cli: 'codex' }], b.id)
    await answer('approve')
    expect((await second).decision).toBe('approve')
    await vi.waitFor(() => expect(existsSync(join(repo, 'lib', 'paywall.ts'))).toBe(true))
    expect(h.recentActions().some(a => a.action === 'approve' && a.args.dept === 'Codex')).toBe(true)
  })

  it('gives a read-only reviewer the exact committed diff even as both checkouts change', async () => {
    const { repo, dir, b } = paywallRepo()
    const base = git(repo, 'rev-parse', 'HEAD').trim()
    const head = git(b.cwd, 'rev-parse', 'HEAD').trim()
    const paywall = join(b.cwd, 'lib', 'paywall.ts')
    writeFileSync(paywall, 'export const staged = true\n')
    git(b.cwd, 'add', '.')
    writeFileSync(paywall, 'export const unstaged = true\n')
    writeFileSync(join(repo, 'README'), 'base moved\n')
    git(repo, 'commit', '-qam', 'other landing')
    // The directive may be rooted outside the builder's repository.
    ;(h as any).directive.workspace = home
    const typed = vi.spyOn(Terminal.prototype, 'type').mockImplementation(async () => {})
    const asked = h.secondOpinion(dir.id, 'Ship?', '', undefined, [{ cli: 'codex' }], b.id)
    git(b.cwd, 'commit', '-qm', 'changed while starting')
    const r = await answer('approve')
    const verdict = await asked
    expect(r.cwd).toBe(repo)
    expect(r.readOnly).toBe(true)
    const prompt = typed.mock.calls[0]![0]
    const command = `git diff --no-ext-diff --no-textconv ${base}..${head} --`
    expect(prompt).toContain(command)
    expect(prompt).toContain(`git show ${head}:`)
    const diff = git(r.cwd, ...command.split(' ').slice(1))
    expect(diff).toContain('+export {}')
    expect(diff).not.toMatch(/staged|base moved/)
    expect(verdict.decision).toBe('none')
    expect(verdict.reasoning).toMatch(/changed/)
    expect(h.recentActions().some(a => a.action === 'approve')).toBe(false)
  })

  it('an approve covers the commit that was read: a later commit shuts the gate again', async () => {
    const { repo, dir, eng, b } = paywallRepo()
    const asked = h.secondOpinion(dir.id, 'Merge the paywall fix?', 'suite green', undefined, [{ cli: 'codex' }], b.id)
    await answer('approve')
    await asked
    writeFileSync(join(b.cwd, 'lib', 'paywall.ts'), 'export const changed = 1\n')
    git(b.cwd, 'commit', '-qam', 'after the read')
    const r = await h.mergeReport(eng.id, b.id)
    expect(r.merged).toBe(false)
    expect(r.reason).toMatch(/Codex/)
    expect(existsSync(join(repo, 'lib', 'paywall.ts'))).toBe(false)
  })

  it('an approve from another reviewer does not clear it, and a branch off the gated paths is not held', async () => {
    const { repo, dir, eng, b } = paywallRepo()
    const asked = h.secondOpinion(dir.id, 'Merge the paywall fix?', 'suite green', undefined, [{ cli: 'claude' }], b.id)
    await answer('approve')
    expect((await asked).decision).toBe('approve')
    expect((await h.mergeReport(eng.id, b.id)).merged).toBe(false)

    const c = h.spawn(eng.id, { label: 'Copy', cli: 'claude', cwd: repo, grade: 2, worktree: true, why: 'G1: test' })
    writeFileSync(join(c.cwd, 'copy.md'), 'words\n'); git(c.cwd, 'add', '.'); git(c.cwd, 'commit', '-qm', 'copy')
    expect((await h.mergeReport(eng.id, c.id)).merged).toBe(true)
  })

  it('with codexGateAny, an approve of the exact commit from any reviewer clears it; a revise does not', async () => {
    const { repo, dir, eng, b } = paywallRepo()
    h.setSettings({ codexGateAny: true })
    const first = h.secondOpinion(dir.id, 'Merge the paywall fix?', 'suite green', undefined, [{ cli: 'claude' }], b.id)
    await answer('revise')
    expect((await first).decision).toBe('revise')
    const held = await h.mergeReport(eng.id, b.id)
    expect(held.merged).toBe(false)
    expect(held.reason).not.toContain('only "codex"')
    const asked = h.secondOpinion(dir.id, 'Merge the paywall fix?', 'suite green', undefined, [{ cli: 'claude' }], b.id)
    await answer('approve')
    expect((await asked).decision).toBe('approve')
    await vi.waitFor(() => expect(existsSync(join(repo, 'lib', 'paywall.ts'))).toBe(true))
  })

  it('the human clears every gate, the Codex gate too', async () => {
    const { repo, eng, b } = paywallRepo()
    expect((await h.mergeReport(eng.id, b.id)).merged).toBe(false)
    h.approve(null, b.id, 'owner read it')
    await vi.waitFor(() => expect(existsSync(join(repo, 'lib', 'paywall.ts'))).toBe(true))
  })

  it('report must name a seat with a worktree', async () => {
    const { dir, eng } = paywallRepo()
    await expect(h.secondOpinion(dir.id, 'q', '', undefined, [{ cli: 'codex' }], eng.id)).rejects.toThrow(/no worktree/)
  })
})

describe('Codex seats only review (settings.codexReviewOnly)', () => {
  it('refuses a Codex builder and still seats a Codex reviewer', async () => {
    const { repo, dir, eng } = paywallRepo()
    h.setSettings({ codexReviewOnly: true })
    expect(() => h.spawn(eng.id, { label: 'B', cli: 'codex', cwd: repo, grade: 2, why: 'G1: test' })).toThrow(/only review/)
    const asked = h.secondOpinion(dir.id, 'Ship?', 'green', undefined, [{ cli: 'codex' }])
    const r = await answer('approve')
    expect(r.cli).toBe('codex')
    expect((await asked).decision).toBe('approve')
  })
})

describe('standing duties wake one head at a time', () => {
  it('two duties due in the same minute start five minutes apart', async () => {
    const { dir } = paywallRepo()
    const duty = { charter: 'c', persona: 'p', grade: 1 as const, duty: 'do the pass', everyMin: 60 }
    h.setSettings({ departments: [{ dept: 'Alpha', ...duty }, { dept: 'Beta', ...duty }] })
    const a = await h.openDepartment(dir.id, 'Alpha')
    const b = await h.openDepartment(dir.id, 'Beta')
    await vi.waitFor(() => expect(h.list().filter(n => n.dept).every(n => n.state === 'quiet')).toBe(true), { timeout: 20_000, interval: 50 })
    const t0 = Date.now() + 61 * 60_000
    const first = await h.duties(t0)
    expect(first).toHaveLength(1)
    expect(await h.duties(t0 + 60_000)).toEqual([])
    const second = await h.duties(t0 + 5 * 60_000 + 1000)
    expect(second).toHaveLength(1)
    expect(new Set([...first, ...second])).toEqual(new Set([a.id, b.id]))
  })
})

describe('lean Claude seats', () => {
  const ctx = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), 'holon-root-'))
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text)
    return { id: 's-1', home: root, socketPath: join(root, 'holon.sock'), mcpEntry: '/dev/null', lead: false, yolo: true }
  }
  it('reads only project and seat settings when the seat file accepts the bypass warning', () => {
    const a = launchFor('claude', ctx({ 'claude-settings.json': '{"skipDangerousModePermissionPrompt":true}' }) as never).args
    expect(a[a.indexOf('--setting-sources') + 1]).toBe('project,local')
  })
  it('keeps the owner settings when the seat file does not, or cannot be read', () => {
    expect(launchFor('claude', ctx({ 'claude-settings.json': '{"enabledPlugins":{}}' }) as never).args).not.toContain('--setting-sources')
    expect(launchFor('claude', ctx({ 'claude-settings.json': 'not json' }) as never).args).not.toContain('--setting-sources')
    expect(launchFor('claude', ctx({}) as never).args).not.toContain('--setting-sources')
  })
})
