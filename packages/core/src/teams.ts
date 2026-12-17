// The org by team, for the app's Teams view: what each department is doing now, who works under it,
// what it did today and when its standing duty runs next. Pure: the view passes in what it has.

export interface TeamSeat { id: string; label: string; parentId: string | null; dept?: string; state: string; status?: string; headline?: string; model?: string; grade?: number; createdAt?: string }
export interface TeamAction { ts: string; caller: string | null; target: string | null; action: string; args: Record<string, unknown> }
export interface TeamDept { dept: string; charter: string; duty?: string; everyMin?: number; at?: string }
export interface TeamEvent { ts: string; who: string; text: string; kind: 'ship' | 'talk' | 'staff' | 'note' }
export interface Team {
  dept: string
  charter: string
  state: 'working' | 'idle' | 'on call' | 'not opened'
  head?: TeamSeat
  now: string                  // what it says it is doing, or its last status when closed
  builders: TeamSeat[]
  events: TeamEvent[]          // today's, newest first
  counts: { merged: number; builders: number; messages: number; notes: number }
  nextDuty: number | null      // epoch ms; null when it has no duty or was never opened
  dutyDue: boolean
}

// Reading, waiting and key presses are how the work is done, not what was done.
const QUIET = new Set(['read_screen', 'wait', 'wait_done', 'press', 'type', 'heartbeat', 'slept', 'sleeping', 'restore', 'compact',
  'interrupt_to_compact', 'resume_after_compact', 'low_battery', 'heal', 'check_passed', 'merge', 'org_review'])
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const clip = (s: string, n = 110) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t }

function describe(a: TeamAction): { text: string; kind: TeamEvent['kind'] } | null {
  const g = a.args
  switch (a.action) {
    case 'merged': return { text: `merged ${str(g.commit)}`.trim(), kind: 'ship' }
    case 'deliver': return { text: `delivered ${clip(str(g.label) || str(g.value), 80)}`, kind: 'ship' }
    case 'update': return { text: `told you: ${clip(str(g.text))}`, kind: 'ship' }
    case 'merge_refused': return { text: `merge refused: ${clip(str(g.reason), 80)}`, kind: 'note' }
    case 'spawn': return { text: `started ${str(g.label)}${g.why ? `: ${clip(str(g.why), 70)}` : ''}`, kind: 'staff' }
    case 'kill': return { text: `closed ${str(g.label)}${g.reason ? `: ${clip(str(g.reason), 70)}` : ''}`, kind: 'staff' }
    case 'message': return { text: `message: ${clip(str(g.text))}`, kind: 'talk' }
    case 'escalate': return { text: `asked up: ${clip(str(g.message))}`, kind: 'talk' }
    case 'second_opinion': return { text: `second opinion: ${clip(str(g.question), 90)}`, kind: 'talk' }
    case 'kb_write': return { text: `wrote ${str(g.kind)}: ${clip(str(g.title), 90)}`, kind: 'note' }
    case 'set_status': return { text: clip(str(g.status)), kind: 'note' }
    case 'duty': return { text: 'standing duty started', kind: 'note' }
    case 'wake_head': return { text: `woken for ${clip(str(g.why), 60)}`, kind: 'staff' }
    case 'benched': return { text: 'closed while idle', kind: 'staff' }
    case 'open_department': return { text: 'department opened', kind: 'staff' }
    default: return QUIET.has(a.action) ? null : { text: a.action.replace(/_/g, ' '), kind: 'note' }
  }
}

// When the duty runs next. A daily time: today's slot, or tomorrow's when today's has run.
export function nextDutyAt(d: TeamDept, last: number, now: number): { at: number; due: boolean } | null {
  if (!d.duty) return null
  if (d.at && /^([01]\d|2[0-3]):[0-5]\d$/.test(d.at)) {
    const t = new Date(now), [h, m] = d.at.split(':').map(Number)
    const slot = new Date(t.getFullYear(), t.getMonth(), t.getDate(), h, m).getTime()
    if (last >= slot) return { at: new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1, h, m).getTime(), due: false }
    return { at: slot, due: now >= slot }
  }
  if (!d.everyMin) return null
  const at = last + d.everyMin * 60_000
  return { at, due: now >= at }
}

export function teams(input: {
  departments: TeamDept[]
  seats: TeamSeat[]
  actions: TeamAction[]
  benched?: Record<string, { id: string; at: string; status?: string }>
  dutyAt?: Record<string, string>
  now?: number
}): Team[] {
  const now = input.now ?? Date.now()
  const day = new Date(now); day.setHours(0, 0, 0, 0)
  const since = day.getTime()
  // Which department a seat id belongs to. Heads come and go (a closed head's id is not in `seats`),
  // so membership is read from the log as well: a department action names its dept, a spawn passes it on.
  const deptOf = new Map<string, string>()
  for (const s of input.seats) if (s.dept) deptOf.set(s.id, s.dept)
  for (const [dept, b] of Object.entries(input.benched ?? {})) deptOf.set(b.id, dept)
  for (const a of input.actions) {
    const d = str(a.args.dept)
    if (d && a.target && ['open_department', 'wake_head', 'duty', 'benched'].includes(a.action)) deptOf.set(a.target, d)
  }
  let grew = true
  while (grew) {
    grew = false
    for (const s of input.seats) if (!deptOf.has(s.id) && s.parentId && deptOf.has(s.parentId)) { deptOf.set(s.id, deptOf.get(s.parentId)!); grew = true }
    for (const a of input.actions) if (a.action === 'spawn' && a.caller && a.target && !deptOf.has(a.target) && deptOf.has(a.caller)) { deptOf.set(a.target, deptOf.get(a.caller)!); grew = true }
  }
  const label = new Map(input.seats.map(s => [s.id, s.label]))
  for (const a of input.actions) if (a.action === 'spawn' && a.target && !label.has(a.target)) label.set(a.target, str(a.args.label) || a.target)

  return input.departments.map((d): Team => {
    const head = input.seats.find(s => s.dept === d.dept)
    const benched = input.benched?.[d.dept]
    const builders = input.seats.filter(s => s.id !== head?.id && deptOf.get(s.id) === d.dept)
    const working = head?.state === 'running' || builders.some(b => b.state === 'running')
    const events: TeamEvent[] = []
    const counts = { merged: 0, builders: 0, messages: 0, notes: 0 }
    for (const a of input.actions) {
      const ts = Date.parse(a.ts)
      if (!(ts >= since)) continue
      // An action belongs to the team that did it; one done to a team by the daemon (a duty, a wake) is its too.
      const mine = (a.caller && deptOf.get(a.caller) === d.dept) || (a.caller === null && a.target !== null && deptOf.get(a.target) === d.dept)
      if (!mine) continue
      const e = describe(a)
      if (!e) continue
      if (a.action === 'merged') counts.merged++
      if (a.action === 'spawn') counts.builders++
      if (a.action === 'message') counts.messages++
      if (a.action === 'kb_write') counts.notes++
      events.push({ ts: a.ts, who: a.caller ? label.get(a.caller) ?? d.dept : 'Holon', ...e })
    }
    events.reverse()
    const opened = !!head || !!benched
    const last = Date.parse(input.dutyAt?.[d.dept] ?? '') || (head?.createdAt ? Date.parse(head.createdAt) : benched ? Date.parse(benched.at) : 0)
    const next = opened ? nextDutyAt(d, last, now) : null
    return {
      dept: d.dept, charter: d.charter, head, builders, events, counts,
      state: working ? 'working' : head ? 'idle' : benched ? 'on call' : 'not opened',
      now: head?.status || head?.headline || benched?.status || '',
      nextDuty: next?.at ?? null, dutyDue: !!next?.due,
    }
  })
}
