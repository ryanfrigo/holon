import { execFile, execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, readdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { historyWarnings, scanAdded } from './secretscan.ts'

// Each code-changing builder gets its own git worktree and branch, so builders never edit
// the same checkout. Work comes back through mergeBranch, one at a time.
export interface Worktree {
  path: string
  branch: string
  base: string        // the checkout it branched from
  baseBranch: string  // the branch it merges back into
}

export interface MergeResult {
  merged: boolean
  reason?: string
  conflicts?: string[]
  commit?: string
  output?: string
  checkFailed?: boolean  // the builder's acceptance check failed on the rebased tree
  testsSkipped?: boolean // this exact tree already passed the same check and tests, so they were not run again
  ms?: { rebase?: number; test?: number; total?: number }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

export function addWorktree(base: string, path: string, branch: string): Worktree {
  const baseBranch = git(base, 'rev-parse', '--abbrev-ref', 'HEAD')
  if (!existsSync(path)) git(base, 'worktree', 'add', '-q', '-b', branch, path, 'HEAD')
  // Untracked config the app needs to run, and installed dependencies, come along.
  for (const f of readdirSync(base).filter(f => /^\.env/.test(f))) {
    if (!existsSync(join(path, f))) copyFileSync(join(base, f), join(path, f))
  }
  if (existsSync(join(base, 'node_modules')) && !existsSync(join(path, 'node_modules'))) {
    symlinkSync(join(base, 'node_modules'), join(path, 'node_modules'))
  }
  return { path, branch, base, baseBranch }
}

// Why a command failed, in words: the exit code, the signal that killed it, or the timeout.
// A suite killed from outside prints nothing, and the banner alone tells the lead nothing.
function whyFailed(err: unknown, timeoutMs: number): string {
  const x = err as { code?: number | string; signal?: string | null; killed?: boolean }
  if (x.killed && x.signal) return `killed by ${x.signal} after the ${Math.round(timeoutMs / 1000)}s timeout (or by something else sending it)`
  if (x.signal) return `killed by ${x.signal}`
  if (typeof x.code === 'number') return `exited with code ${x.code}`
  return `could not run (${x.code ?? (err as Error)?.message ?? 'unknown error'})`
}

// The Node spec reporter puts the useful part before the assertion diff. Never
// forward the diff, test titles or command from a recognized failing test report.
// Only a location in the submitted tree and small numeric counts can pass.
function failedTests(cwd: string, tree: string, text: string): string | undefined {
  const clean = stripVTControlCharacters(text)
  if (!/^[ \t]*(?:test at |ℹ fail [1-9]|✖ |FAIL[ \t]|not ok \d|⎯+ Startup Error ⎯)/m.test(clean)) return
  const total = /^ℹ tests (\d{1,8})\r?$/m.exec(clean)?.[1]
  const fail = /^ℹ fail (\d{1,8})\r?$/m.exec(clean)?.[1]
  const count = total && fail && +fail > 0 && +fail <= +total ? fail + ' failed of ' + total : 'test output withheld'
  const files = new Map<string, string>()
  for (const m of clean.matchAll(/^[ \t]*(?:test at |FAIL[ \t]+)(?:\.\/)?([\w][\w./-]{0,195}\.(?:spec|test)\.[cm]?[tj]sx?)(:\d{1,7}(?::\d{1,6})?)?(?=[ \t\r\n]|$)/gm)) {
    if (m[1].includes('..') || files.has(m[1])) continue
    files.set(m[1], m[2] ?? '')
    if (files.size >= 8) break
  }
  if (!files.size) return count
  try {
    const paths = git(cwd, 'ls-tree', '-rz', '--name-only', tree, '--', ...files.keys()).split('\0')
    const safe = paths.filter(p => files.has(p)).slice(0, 4).map(p => p + files.get(p))
    return [count, ...safe].join(' · ')
  } catch { return count }
}

export function run(cmd: string, cwd: string, timeoutMs: number, env?: Record<string, string>) {
  return execute(cmd, cwd, timeoutMs, env)
}

function execute(cmd: string, cwd: string, timeoutMs: number, env?: Record<string, string>, testTree?: string): Promise<{ ok: boolean; output: string; why?: string; code?: number; report?: string }> {
  return new Promise(resolve => execFile(process.env.SHELL || '/bin/zsh', ['-lc', cmd], { cwd, timeout: timeoutMs, maxBuffer: 20 << 20, ...(env ? { env: { ...process.env, ...env } } : {}) },
    (err, stdout, stderr) => {
      const report = err && testTree ? failedTests(cwd, testTree, stdout + '\n' + stderr) : undefined
      resolve({ ok: !err, output: report ?? (stdout + stderr).slice(-3000), ...(report ? { report } : {}),
        ...(err ? { why: whyFailed(err, timeoutMs), ...(typeof err.code === 'number' ? { code: err.code } : {}) } : {}) })
    }))
}

// A builder's acceptance check: a shell command that proves its work is done.
// Async on purpose: a slow check (a test suite, say) must not freeze the daemon
// and every terminal in the org with it.
function runCheck(check: string, cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('/bin/sh', ['-c', check], { cwd, encoding: 'utf8', timeout: 10 * 60_000, maxBuffer: 10 << 20 },
      (err, stdout, stderr) => {
        const out = String(stdout ?? '')
        const errOut = String(stderr ?? '')
        if (!err) return resolve(out)
        const e = err as Error & { stdout?: string; stderr?: string }
        e.stdout ??= out
        e.stderr ??= errOut
        reject(e)
      })
  })
}

// What the branch adds, scanned for credentials: the file and the line of anything that looks
// like a secret, never the secret itself. A warning refuses the merge; a line carrying the
// secret-scan:allow marker does not. A scan that cannot run also refuses: a security gate that
// lets the merge through when it is blind is not a gate.
const secretScan = (wt: Worktree, head: string): { text: string; reason?: string } => {
  try {
    const base = git(wt.path, 'rev-parse', wt.baseBranch)
    const read = (...args: string[]) => execFileSync('git', ['-C', wt.path, ...args],
      { encoding: 'utf8', maxBuffer: 20 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
    const diff = read('diff', '-U0', `${base}...${head}`)
    const { warnings: visible, allowed } = scanAdded(diff)
    const warnings = visible.length ? visible : historyWarnings(diff, read('log', '-p', '-m', '-U0', '--format=', `${base}..${head}`))
    const at = (xs: { file: string; line: number }[]) => xs.map(x => `${x.file}:${x.line}`).join(', ')
    if (warnings.length) return { text: '', reason: `secret scan: ${warnings.length} warning(s) at ${at(warnings)}; add // secret-scan:allow to lines that are not secrets` }
    return { text: allowed.length ? `secret scan: 0 warnings, ${allowed.length} allowed (${at(allowed)})` : 'secret scan: clean' }
  } catch {
    // The git error is not repeated: it can quote the diff it failed on.
    return { text: '', reason: 'secret scan could not run; merge refused until the branch can be scanned' }
  }
}

// Trees that passed their check and tests, keyed by content (the tree of the rebased HEAD), the
// checkout and the commands. A merge refused for a reason outside the tests (the base checkout
// had a dirty file, the fast-forward raced) and submitted again on an unchanged base is the same
// tree: the suite is not paid for twice. A moved base gives a different tree, so it is tested anew.
// A failure is never remembered, and nothing is fast-forwarded that was not tested as it stands.
const passed = new Set<string>()
const remember = (key: string) => { passed.add(key); if (passed.size > 500) passed.delete(passed.values().next().value!) }

// Uncommitted base files the branch also changes: those, and only those, stop a fast-forward.
const blockingBaseFiles = (wt: Worktree): string[] => {
  const dirty = git(wt.base, 'status', '--porcelain', '--untracked-files=no').split('\n').filter(Boolean).map(l => l.replace(/^\s*\S+\s+/, ''))
  const touched = new Set(git(wt.path, 'diff', '--name-only', `${wt.baseBranch}...HEAD`).split('\n').filter(Boolean))
  return dirty.filter(f => !isNotes(f) && touched.has(f))
}
const baseBlockedReason = (wt: Worktree, files: string[]) =>
  `the base checkout ${wt.base} has uncommitted changes (${files.slice(0, 5).join(', ')}) in files this branch changes; commit them there, then merge_report again`

// Files leads append to in the base checkout itself, between merges.
const isNotes = (path: string) => path === 'HOLON-LOG.md' || path.startsWith('docs/inbox/')

// Rebase onto the base branch, run the acceptance check and the tests in the worktree, then
// fast-forward the base. Nothing reaches the base unless both pass on the rebased code.
export async function mergeBranch(wt: Worktree, testCmd?: string, check?: string, timeoutMs = 20 * 60_000): Promise<MergeResult> {
  const t0 = Date.now()
  const r = await mergeBranchInner(wt, testCmd, check, timeoutMs, 0, { rebase: 0, test: 0 })
  return { ...r, ms: { ...r.ms, total: Date.now() - t0 } }
}

async function mergeBranchInner(wt: Worktree, testCmd: string | undefined, check: string | undefined, timeoutMs: number, retries: number, ms: { rebase: number; test: number }): Promise<MergeResult> {
  if (git(wt.path, 'status', '--porcelain', '--untracked-files=no')) return { merged: false, reason: 'uncommitted changes in the worktree; commit them first' }
  if (git(wt.path, 'rev-list', '--count', `${wt.baseBranch}..HEAD`) === '0') return { merged: false, reason: 'nothing to merge: the branch has no new commits' }
  // Known before any test minute is spent: a refusal here costs the queue nothing.
  const early = blockingBaseFiles(wt)
  if (early.length) return { merged: false, reason: baseBlockedReason(wt, early), ms }
  // Before the rebase and the tests: what the branch adds, scanned for credentials. A warning
  // refuses the merge outright; otherwise the scan line rides along in the output as before.
  const submitted = git(wt.path, 'rev-parse', 'HEAD')
  let scan = secretScan(wt, submitted)
  if (scan.reason) return { merged: false, reason: scan.reason, ms }
  const withScan = (out: string) => (out ? `${out}\n${scan.text}` : scan.text)
  const tr = Date.now()
  try {
    git(wt.path, 'rebase', '-q', wt.baseBranch)
  } catch {
    const conflicts = git(wt.path, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean)
    git(wt.path, 'rebase', '--abort')
    return { merged: false, reason: `conflicts with ${wt.baseBranch}; resolve them in the worktree (rebase onto ${wt.baseBranch}) and submit again`, conflicts, ms }
  }
  ms.rebase = Date.now() - tr
  // What lands is this commit, not whatever the branch name means after the tests: a person can commit
  // in their own checkout meanwhile, and a tag can carry the same name.
  let tested = git(wt.path, 'rev-parse', 'HEAD')
  // A rebase can drop a patch that marked a fixture. Check the exact new range.
  if (tested !== submitted) scan = secretScan(wt, tested)
  if (scan.reason) return { merged: false, reason: scan.reason, ms }
  let output = ''
  const key = `${git(wt.path, 'rev-parse', `${tested}^{tree}`)}\0${wt.base}\0${check ?? ''}\0${testCmd ?? ''}`
  const already = passed.has(key)
  if (check && !already) {
    try {
      await runCheck(check, wt.path)
    } catch (err) {
      const x = err as { stdout?: string; stderr?: string }
      output = `${x.stdout ?? ''}${x.stderr ?? ''}`
      return { merged: false, checkFailed: true, reason: `the acceptance check failed: ${check}\n${output.slice(-1500)}`, output: withScan(output.slice(-3000)) }
    }
  }
  if (testCmd && !already) {
    const tt = Date.now()
    const t = await execute(testCmd, wt.path, timeoutMs, undefined, tested)
    ms.test += Date.now() - tt
    output = t.output
    if (!t.ok) {
      const quiet = !output.trim()
      return { merged: false, reason: `tests failed: ${t.report ?? testCmd} (${t.why})${quiet ? ' with no output' : ''}`, output: withScan(output), ms }
    }
  }
  // A command may have passed on work that no longer matches the submitted tree.
  if (git(wt.path, 'status', '--porcelain', '--untracked-files=no')) return { merged: false, reason: 'uncommitted changes in the worktree after tests; submit a clean checkout', output: withScan(output), ms }
  if (git(wt.path, 'rev-parse', 'HEAD') !== tested) return { merged: false, reason: 'the branch got new commits while its tests ran; submit it again', output: withScan(output), ms }
  if (!already && (check || testCmd)) remember(key)
  // Somebody may have switched the base checkout during the tests: the merge would move that branch.
  const on = git(wt.base, 'rev-parse', '--abbrev-ref', 'HEAD')
  if (on !== wt.baseBranch) return { merged: false, reason: `the base checkout is on ${on} now, not on ${wt.baseBranch}; submit again when it is back`, output: withScan(output), ms }
  // Uncommitted edits in the base only stop the fast-forward when the branch changes the same
  // file; a log or data file the org appends to (outreach CSVs, say) is left as it is.
  const blocking = blockingBaseFiles(wt)
  if (blocking.length) return { merged: false, reason: baseBlockedReason(wt, blocking), output: withScan(output), ms }
  const dirty = git(wt.base, 'status', '--porcelain', '--untracked-files=no').split('\n').filter(Boolean).map(l => l.replace(/^\s*\S+\s+/, ''))
  // An org's own notes (its log, its inbox) can land without another test run, but a
  // concurrent code change can also be picked up when we rebase onto those notes.
  const notes = dirty.filter(isNotes)
  if (notes.length) {
    const beforeNotes = tested
    git(wt.base, 'commit', '-qm', `chore: commit org notes before merge (${notes.join(', ')})`, '--', ...notes)
    try {
      git(wt.path, 'rebase', '-q', wt.baseBranch)
      tested = git(wt.path, 'rev-parse', 'HEAD')
      scan = secretScan(wt, tested)
      if (scan.reason) return { merged: false, reason: scan.reason, ms }
    } catch {
      const conflicts = git(wt.path, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean)
      git(wt.path, 'rebase', '--abort')
      return { merged: false, reason: `conflicts with ${wt.baseBranch}; resolve them in the worktree (rebase onto ${wt.baseBranch}) and submit again`, conflicts, ms }
    }
    const beyondNotes = git(wt.path, 'diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none',
      beforeNotes, tested, '--', ...notes.map(f => `:(exclude,literal)${f}`))
    if (beyondNotes) {
      if (retries < 2) return mergeBranchInner(wt, testCmd, check, timeoutMs, retries + 1, ms)
      return { merged: false, reason: 'code kept changing during notes rebases; submit again', output: withScan(output), ms }
    }
  }
  try {
    git(wt.base, 'merge', '-q', '--ff-only', tested)
  } catch (err) {
    // The base moved while the tests ran (a lead committed its log, another merge landed):
    // rebase onto it and test again, rather than bouncing the work to the back of the queue. Twice:
    // with one retry, five of seventeen refusals in six hours were this race (2026-12-10).
    const moved = git(wt.path, 'rev-list', '--count', `HEAD..${wt.baseBranch}`) !== '0'
    if (moved && retries < 2) return mergeBranchInner(wt, testCmd, check, timeoutMs, retries + 1, ms)
    return { merged: false, reason: moved ? `${wt.baseBranch} moved during each of ${retries + 1} test runs; submit again` : `the base checkout refused the fast-forward: ${(err as Error).message.split('\n')[0]}`, output: withScan(output), ms }
  }
  return { merged: true, commit: git(wt.base, 'rev-parse', '--short', 'HEAD'), output: withScan(output).slice(-1500), ...(already && (check || testCmd) ? { testsSkipped: true } : {}), ms }
}

// What a branch changes against its base branch, and the commit an approval is pinned to.
export const changedFiles = (wt: Worktree) => git(wt.path, 'diff', '--name-only', `${wt.baseBranch}...HEAD`).split('\n').filter(Boolean)
export const headCommit = (wt: Worktree) => git(wt.path, 'rev-parse', 'HEAD')

// Commits on the branch that the base doesn't have yet (uncommitted files don't count).
export const unmergedCommits = (wt: Worktree): number => {
  try { return Number(git(wt.path, 'rev-list', '--count', `${wt.baseBranch}..HEAD`)) || 0 } catch { return 0 }
}

// True when the builder still holds work the base branch does not: commits the merge queue
// has not landed, or edits in the tree nobody committed. Retiring a builder like this would
// throw the work away, so the caller keeps the seat until the work is merged.
export const hasUnmergedWork = (wt: Worktree): boolean => {
  try {
    if (Number(git(wt.path, 'rev-list', '--count', `${wt.baseBranch}..HEAD`)) > 0) return true
    return git(wt.path, 'status', '--porcelain').length > 0
  } catch {
    return false
  }
}

// The diff's stable identity, unchanged by a rebase onto a newer base. Approvals keyed by
// this survive the merge queue's own rebase.
export const patchId = (wt: Worktree, range = `${wt.baseBranch}...HEAD`) => {
  const diff = execFileSync('git', ['-C', wt.path, 'diff', '--no-ext-diff', '--no-textconv', range, '--'], { encoding: 'utf8', maxBuffer: 20 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
  if (!diff.trim()) return ''
  const out = execFileSync('git', ['-C', wt.path, 'patch-id', '--stable'], { input: diff, encoding: 'utf8', maxBuffer: 20 << 20 })
  return out.trim().split(/\s+/)[0] ?? ''
}

// Resolve the same merge base as baseBranch...HEAD once. The reviewer and the gate must
// use exactly the same commits even if a builder commits or the merge queue advances.
export function reviewTarget(wt: Worktree) {
  const head = headCommit(wt)
  const base = git(wt.path, 'merge-base', wt.baseBranch, head)
  const range = `${base}..${head}`
  return { head, range, keys: [`${wt.branch}@${head}`, `${wt.branch}#${patchId(wt, range)}`] }
}

// Removes the worktree only when nothing uncommitted would be lost. The branch stays.
export function removeWorktree(wt: Worktree): boolean {
  if (!existsSync(wt.path)) return true
  if (git(wt.path, 'status', '--porcelain', '--untracked-files=no')) return false
  git(wt.base, 'worktree', 'remove', '--force', wt.path)
  return true
}
