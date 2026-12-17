import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, directorPlace, mergeSettings, place } from '../src/org.ts'

describe('directorModel', () => {
  it('puts only the Director on the chosen Claude model', () => {
    const s = mergeSettings(DEFAULT_SETTINGS, { directorModel: 'fable' })
    expect(directorPlace('claude', s)).toMatchObject({ cli: 'claude', grade: 3, model: 'fable' })
    expect(place(3, 'claude', s).model).toBe('opus')            // other grade 3 seats keep their model
    expect(directorPlace('codex', s).model).toBe(s.gradeModels.codex[3])   // a Claude model name means nothing to Codex
  })
  it('falls back to the grade 3 model when unset or cleared', () => {
    expect(directorPlace('claude', DEFAULT_SETTINGS).model).toBe('opus')
    const cleared = mergeSettings(mergeSettings(DEFAULT_SETTINGS, { directorModel: 'fable' }), { directorModel: '' })
    expect(directorPlace('claude', cleared).model).toBe('opus')
  })
})
