// Pure rules the desktop Board, Health page and action log share, so one org reads the same on each.

/** An agent seat that is up but doing nothing. Shell terminals are tools, not seats, so they never count. */
export function idleSeats(seats: { cli: string; state: string }[]): number {
  return seats.filter(s => s.cli !== 'shell' && s.state === 'quiet').length
}

// The log records these with no caller because no seat did them, and neither did the owner: the daemon did.
const DAEMON_ACTIONS = new Set(['heal', 'heartbeat', 'quota_fallback', 'quota_restore', 'director_model_fallback', 'director_model_restore', 'quota_route', 'pools_out', 'slept', 'sleeping', 'low_battery',
  'gateway_down', 'restore', 'restore_paused', 'org_review', 'needle_review', 'audit_round', 'compact', 'interrupt_to_compact', 'resume_after_compact',
  'retired', 'benched', 'duty', 'wake_head', 'bounce', 'bounce_escalate', 'stuck_prompt', 'critic_reassigned', 'seat_council', 'dissolve_council',
  'proposal_passed', 'director_on_opus', 'directive_suggested'])
export const byDaemon = (a: { caller: string | null; action: string }) => a.caller === null && DAEMON_ACTIONS.has(a.action)

export interface LogEntry { ts: string; action: string; args: Record<string, unknown> }
export type FoldedEntry<T extends LogEntry> = { entry: T; count: number; first: string; minutes: number }

/** Runs of 'slept' become one row: the last one, how many, when the run began, and the minutes added up.
 *  Anything else passes through unchanged with a count of 1. */
export function foldSlept<T extends LogEntry>(entries: T[]): FoldedEntry<T>[] {
  const out: FoldedEntry<T>[] = []
  for (const entry of entries) {
    const minutes = entry.action === 'slept' ? Number(entry.args.minutes) || 0 : 0
    const prev = out.at(-1)
    if (entry.action === 'slept' && prev?.entry.action === 'slept') {
      prev.entry = entry; prev.count++; prev.minutes += minutes
    } else out.push({ entry, count: 1, first: entry.ts, minutes })
  }
  return out
}

/** How the Waiting signal reads. Asks to the owner are not the org failing: the org is parked on a person,
 *  so they never turn the signal red. Asks between seats still do once they age. */
export function waitingLevel(open: { to: string | null; ts: string }[], now: number): 'good' | 'watch' | 'bad' {
  const seats = open.filter(e => e.to !== null)
  if (open.length === 0) return 'good'
  const oldest = seats.length ? Math.max(...seats.map(e => now - Date.parse(e.ts))) : 0
  return seats.length && oldest >= 15 * 60_000 ? 'bad' : 'watch'
}
