import { describe, expect, it } from 'vitest'
import { codexReady, startupKeys } from '../src/watcher.ts'

// Captured from codex-cli 0.169.0 on 2026-12-06, after a plugin update changed its hooks.
const HOOKS = ['  Hooks need review', '  3 hooks are new or changed.', '  Hooks can run outside the sandbox after you trust them.',
  '› 1. Review hooks', '  2. Trust all and continue', "  3. Continue without trusting (hooks won't run)", '  enter confirm · esc skip'].join('\n')

describe('first-run screens', () => {
  it('skips the Codex hooks review and never trusts hooks for the owner', () => {
    expect(startupKeys(HOOKS)).toEqual(['Escape'])
  })
  it('still answers the folder-trust screens', () => {
    expect(startupKeys('Do you trust this folder?\n❯ 1. Yes, proceed\n  2. No, exit')).toEqual(['Down', 'Enter'])
    expect(startupKeys('Do you trust the contents of this directory?')).toEqual(['Enter'])
  })
  it('presses nothing at a normal prompt', () => {
    expect(startupKeys('› Ask Codex to do anything')).toBeNull()
  })
})

it('the hooks list a late dialog opens: Esc closes it, Enter sends the waiting brief', () => {
  const list = `  Hooks
  Lifecycle hooks from config and enabled plugins.
  ⚠ 3 hooks need review before they can run.
  Event                 Installed   Active      Review      Description
› SessionStart          1           0           1           When a new session starts
  t trust all · enter review · esc close`
  expect(startupKeys(list)).toEqual(['Escape', 'Enter'])
  expect(startupKeys('› Ask Codex to do anything\n  GPT-6-Luna medium · ~/dev/x')).toBeNull()
})

it('Codex is ready only when its status line is drawn', () => {
  expect(codexReady('› Ask Codex to do anything\n  ? for shortcuts')).toBe(false)
  expect(codexReady('  >_ OpenAI Codex (v0.169.0)\n     ~/dev/shop\n› Ask Codex to do anything\n  ? for shortcuts')).toBe(false)
  expect(codexReady('› Ask Codex to do anything\n  GPT-6-Luna medium · ~/dev/shop\n  ← for agents · ? for shortcuts')).toBe(true)
  expect(codexReady('› 1. Review hooks\n  enter confirm · esc skip')).toBe(false)
})
