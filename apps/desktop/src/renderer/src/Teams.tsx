import { useEffect, useMemo, useState } from 'react'
import { holon, type Action, type Directive, type Node, type Settings } from './holon.ts'
import { teams, type Team } from '../../../../../packages/core/src/teams.ts'

// The org by team: what each department is doing now, who works under it, what it did today,
// its last report to the board and when its standing duty runs next.
interface KbItem { path: string; title: string; updated: string }

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const when = (ms: number, now: number) => {
  const d = new Date(ms), t = new Date(now)
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime()) / 86_400_000)
  return days === 0 ? clock(ms) : days === 1 ? `tomorrow ${clock(ms)}` : d.toLocaleDateString([], { weekday: 'short' }) + ' ' + clock(ms)
}
const STATE_CLASS: Record<Team['state'], string> = { working: 'running', idle: 'quiet', 'on call': 'paused', 'not opened': 'exited' }

export function Teams({ nodes, actions, directive, onOpen }: { nodes: Node[]; actions: Action[]; directive: Directive | null; onOpen: (id: string) => void }) {
  const [settings, setSettings] = useState<Settings | null>(null)
  const [reports, setReports] = useState<KbItem[]>([])
  const [open, setOpen] = useState<{ path: string; body: string } | null>(null)
  const [more, setMore] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    const load = () => {
      holon.call<Settings>('settings').then(setSettings).catch(() => {})
      holon.call<KbItem[]>('kb_list').then(l => setReports(l.filter(e => /^Report /i.test(e.title)))).catch(() => {})
      setNow(Date.now())
    }
    load()
    const t = setInterval(load, 30_000)
    return () => clearInterval(t)
  }, [])

  const list = useMemo(() => teams({
    departments: settings?.departments ?? [], seats: nodes, actions, now,
    benched: (directive as any)?.benched, dutyAt: (directive as any)?.dutyAt,
  }), [settings, nodes, actions, directive, now])

  if (!settings) return <div className="page" />
  if (!list.length) return <div className="page"><div className="welcome"><h3>No departments yet.</h3><p>Add departments in Settings, and each one shows here with its work.</p></div></div>

  const working = list.filter(t => t.state === 'working').length
  const builders = list.reduce((n, t) => n + t.builders.length, 0)
  const merged = list.reduce((n, t) => n + t.counts.merged, 0)
  // The newest report whose title names the department.
  const reportFor = (dept: string) => reports.find(r => r.title.toLowerCase().startsWith(`report ${dept.toLowerCase()}`))
  const read = (path: string) => open?.path === path ? setOpen(null)
    : holon.call<{ body: string }>('kb_read', { path }).then(e => setOpen({ path, body: e.body })).catch(() => {})

  return (
    <div className="page">
      <div className="health-head">
        <b>{working} of {list.length} teams working</b>
        <span>{builders} builder{builders === 1 ? '' : 's'} open · {merged} merge{merged === 1 ? '' : 's'} today{settings.privacy === 'strict' ? ' · private project' : ''}</span>
      </div>
      <div className="teams">
        {list.map(t => {
          const rep = reportFor(t.dept)
          const shown = more === t.dept ? t.events : t.events.slice(0, 4)
          return (
            <section key={t.dept} className={`team ${STATE_CLASS[t.state]}`}>
              <header>
                <span className={`dot ${STATE_CLASS[t.state]}`} />
                <b>{t.dept}</b>
                <span className={`pill ${STATE_CLASS[t.state]}`}>{t.state}</span>
                {t.head && <button className="link" onClick={() => onOpen(t.head!.id)}>Open</button>}
              </header>
              <p className="team-now" title={t.charter}>{t.now || (t.state === 'not opened' ? 'The Director has not opened this department.' : 'No status yet.')}</p>
              {t.builders.length > 0 && (
                <ul className="team-builders">
                  {t.builders.map(b => (
                    <li key={b.id}>
                      <button className="link" onClick={() => onOpen(b.id)}><span className={`dot ${b.state}`} />{b.label}</button>
                      <span className="muted">{b.status || b.headline || ''}</span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="team-meta muted">
                {t.nextDuty !== null && <span>{t.dutyDue ? 'Duty due now' : `Next duty ${when(t.nextDuty, now)}`}</span>}
                <span>Today: {t.counts.merged} merged · {t.counts.builders} builders · {t.counts.messages} messages · {t.counts.notes} notes</span>
              </div>
              {shown.length > 0 && (
                <ol className="team-events">
                  {shown.map((e, i) => (
                    <li key={e.ts + i} className={e.kind}>
                      <time>{clock(Date.parse(e.ts))}</time>
                      <span>{e.who !== t.dept && <i>{e.who} </i>}{e.text}</span>
                    </li>
                  ))}
                </ol>
              )}
              {t.events.length > 4 && <button className="link" onClick={() => setMore(more === t.dept ? null : t.dept)}>{more === t.dept ? 'Show less' : `All ${t.events.length} today`}</button>}
              {rep && (
                <div className="team-report">
                  <button className="link" onClick={() => read(rep.path)}>{rep.title}</button>
                  {open?.path === rep.path && <pre>{open.body}</pre>}
                </div>
              )}
            </section>
          )
        })}
      </div>
    </div>
  )
}
