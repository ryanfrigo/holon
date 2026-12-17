import { useEffect, useState } from 'react'
import { errorText, holon, type Action } from './holon.ts'
import type { BranchState, Commit, Pipeline, PipelineBranch, PipelineEvent } from '../../../../../packages/core/src/pipeline.ts'

// From branch to production: what is live, what is on the base branch and waits, what the merge
// queue does now, and what every branch still holds. One question per block, worst news first.

const age = (ms: number) => { const m = Math.max(0, Math.round(ms / 60_000)); return m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days` }
const short = (c: Commit) => c.hash.slice(0, 7)
const GROUPS: { state: BranchState; title: string; note: string }[] = [
  { state: 'refused', title: 'Sent back', note: 'The queue refused it and nobody has committed since.' },
  { state: 'stranded', title: 'Stranded', note: 'It holds work that is not on the base branch, and nobody is on it.' },
  { state: 'working', title: 'In work', note: 'A seat holds it, or it changed in the last two hours.' },
  { state: 'parked', title: 'Parked', note: 'Held on purpose. The reason is the branch description in git.' },
  { state: 'contained', title: 'Inside another branch', note: 'It lands when the larger branch lands.' },
  { state: 'landed', title: 'Already on the base branch', note: 'Safe to delete: every change is there under another commit.' },
]
const EVENT: Record<string, string> = { merged: 'merged', merge_refused: 'refused', deployed: 'deployed', deploy_failed: 'deploy failed', deploy_blocked: 'waits for a migration', deploy_waits: 'waits for another deploy', deploy_skipped: 'deploy skipped', pushed: 'pushed to GitHub', push_failed: 'push failed' }
const BAD = new Set(['merge_refused', 'deploy_failed', 'deploy_blocked', 'deploy_skipped', 'push_failed'])
const SHIPS = /^(merge|deploy|push)/

export function PipelineView({ actions, onOpen }: { actions: Action[]; onOpen: (id: string) => void }) {
  const [p, setP] = useState<Pipeline | null>(null)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now())
  // Read again when the log says something merged or shipped, and every 20 s for commits made outside.
  const last = actions.findLast(a => SHIPS.test(a.action))?.ts
  useEffect(() => {
    let on = true
    const load = () => holon.call<Pipeline>('pipeline').then(r => { if (on) { setP(r); setError(''); setNow(Date.now()) } }, e => { if (on) setError(errorText(e)) })
    load()
    const t = setInterval(load, 20_000)
    return () => { on = false; clearInterval(t) }
  }, [last])

  if (!p) return <div className="page"><p className="muted">{error || 'Reading the branches…'}</p></div>
  const waited = p.waitingSince === null ? 0 : now - p.waitingSince
  const late = waited > 60 * 60_000
  const failed = p.events.find(e => /^deploy/.test(e.action) && e.action !== 'deploy_waits')
  return (
    <div className="page pipeline">
      {error && <p className="error">{error}</p>}
      <div className="pipe-road">
        <section className="pipe-stop">
          <h2>Production</h2>
          {p.live ? <><b>{short(p.live)}</b><p>{p.live.subject}</p><span className="muted">committed {age(now - p.live.at)} ago</span></> : <p className="muted">No deploy is recorded for this project.</p>}
        </section>
        <section className={`pipe-stop ${late ? 'bad' : p.waiting.length ? 'watch' : ''}`}>
          <h2>On {p.branch}, not live</h2>
          {!p.live ? <p className="muted">—</p> : p.waiting.length === 0 ? <><b>0</b><p>Everything on {p.branch} is live.</p></> : <><b>{p.waiting.length}</b><p>for {age(waited)}</p></>}
          {p.deploying && <span className="muted">deploy of {p.deploying.commit} runs, {age(now - p.deploying.since)}</span>}
          {!p.deploying && p.waiting.length > 0 && failed && BAD.has(failed.action) && <span className="error">{failed.text}</span>}
        </section>
        <section className="pipe-stop">
          <h2>Merge queue</h2>
          <b>{p.queue.length}</b>
          {p.queue.length === 0 ? <p>Empty.</p> : <ol>{p.queue.map(q => <li key={q.branch}>{q.branch} <span className="muted">{q.testing ? 'in test' : `waits ${age(now - q.since)}`}</span></li>)}</ol>}
        </section>
        <section className={`pipe-stop ${p.remote && p.remote.behind > 20 ? 'watch' : ''}`}>
          <h2>GitHub</h2>
          {p.remote ? <><b>{p.remote.behind === 0 ? 'Current' : `${p.remote.behind} behind`}</b><p>{p.remote.url.replace(/^.*[:/]([^/]+\/[^/]+?)(\.git)?$/, '$1')}</p></> : <p className="muted">No copy on a remote.</p>}
        </section>
      </div>
      {p.waiting.length > 0 && (
        <details className="pipe-waiting" open={p.waiting.length <= 8}>
          <summary>{p.waiting.length} commit{p.waiting.length === 1 ? '' : 's'} on {p.branch}, not live</summary>
          <ul>{p.waiting.map(c => <li key={c.hash}><code>{short(c)}</code><span>{c.subject}</span><time>{age(now - c.at)}</time></li>)}</ul>
        </details>
      )}
      <div className="pipe-cols">
        <div>
          {GROUPS.map(g => {
            const rows = p.branches.filter(b => b.state === g.state)
            if (!rows.length) return null
            const quiet = g.state === 'contained' || g.state === 'landed'
            return (
              <details key={g.state} className={`pipe-group ${g.state}`} open={!quiet}>
                <summary>{g.title} <span className="count">{rows.length}</span><span className="muted">{g.note}</span></summary>
                {rows.map(b => <Row key={b.name} b={b} base={p.branch} now={now} onOpen={onOpen} />)}
              </details>
            )
          })}
          {p.branches.length === 0 && <p className="muted">No branch holds work outside {p.branch}.</p>}
        </div>
        <section className="pipe-events">
          <h2>Merges and deploys</h2>
          {p.events.length === 0 && <p className="muted">Nothing yet.</p>}
          <ol>{p.events.map((e, i) => <Event key={e.ts + i} e={e} />)}</ol>
        </section>
      </div>
    </div>
  )
}

function Row({ b, base, now, onOpen }: { b: PipelineBranch; base: string; now: number; onOpen: (id: string) => void }) {
  const [step, setStep] = useState<'' | 'sure' | 'sent'>('')
  const [said, setSaid] = useState('')
  useEffect(() => { if (step !== 'sure') return; const t = setTimeout(() => setStep(''), 5000); return () => clearTimeout(t) }, [step])
  // A merge is production, so it takes a second click. A seat's branch is its lead's to merge.
  const canLand = !b.seat && !b.conflict && b.ahead > 0
  const land = () => {
    if (step !== 'sure') { setStep('sure'); return }
    setStep('sent'); setSaid('In the queue.')
    holon.call<{ merged: boolean; commit?: string; reason?: string }>('land_branch', { branch: b.name })
      .then(r => setSaid(r.merged ? `Merged as ${r.commit}.` : r.reason ?? 'Refused.'), e => setSaid(errorText(e))).finally(() => setStep(''))
  }
  return (
    <div className="pipe-row">
      <div className="pipe-name"><b>{b.name}</b><time>{age(now - b.tip.at)}</time></div>
      <p>{b.tip.subject}</p>
      <div className="pipe-meta">
        <span title={`${b.ahead} commits not on ${base}, ${b.behind} commits on ${base} it does not have`}>+{b.ahead} −{b.behind}</span>
        {b.conflict && b.ahead > 0 && <span className="error">conflicts with {base}</span>}
        <span className="muted">{said || b.why}</span>
        {b.seat && <button className="link" onClick={() => onOpen(b.seat!.id)}>Open seat</button>}
        {canLand && <button className="link" disabled={step === 'sent'} onClick={land} title={`Rebases the branch on ${base}, runs the tests, merges and deploys`}>{step === 'sure' ? 'Click again: test, merge and deploy' : 'Merge'}</button>}
      </div>
    </div>
  )
}

function Event({ e }: { e: PipelineEvent }) {
  return (
    <li className={BAD.has(e.action) ? 'bad' : e.action}>
      <time>{new Date(e.ts).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</time>
      <span title={e.text}><b>{EVENT[e.action] ?? e.action}</b> {e.commit && <code>{e.commit}</code>} {e.branch && e.action.startsWith('merge') ? e.branch : ''}{BAD.has(e.action) && e.text ? <i>{e.text}</i> : null}</span>
    </li>
  )
}
