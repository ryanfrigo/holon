import { execFile } from 'node:child_process'

// The Claude login on this Mac expires on a date, and when it does every Claude seat in every org
// stops. Seats printed "Your login expires in N days" for 3 days and nobody told the owner.
// `claude auth status` prints JSON; only loginExpiresAt is read from it, nothing else is kept.
// 7 days, not 48h: a 48h warning can fall after the owner has left for a week.
export const WARN_MS = 7 * 24 * 3600_000
// The status call starts a CLI; once every few minutes is plenty for a date that moves in days.
const EVERY_MS = 10 * 60_000
export const LOGIN_ASK = 'The Claude login '
export const EXPIRED_ASK = 'The Claude login expired '
// The seats whose screens say the login is gone, raised by heal; check() leaves it to heal to close.
export const LOST_ASK = 'The Claude login stopped working on '
export const lostText = (labels: string[]) =>
  `${LOST_ASK}${labels.length} seat${labels.length === 1 ? '' : 's'}: ${labels.join(', ')}. Their screens say "Please run /login". Run /login in Claude once; Holon restarts these seats when the login is renewed.`
export const lostLabels = (message: string) => message.startsWith(LOST_ASK) ? /^\d+ seats?: (.*?)\. Their screens say/.exec(message.slice(LOST_ASK.length))?.[1]!.split(', ') ?? [] : []

// null: no login, a failed call, or output that is not the expected JSON. None of those raise anything.
export function parseLoginExpiry(text: string): number | null {
  try {
    const at = Date.parse(JSON.parse(text)?.loginExpiresAt)
    return Number.isFinite(at) ? at : null
  } catch { return null }
}

export const readLoginExpiry = (): Promise<number | null> => new Promise(resolve => {
  if (process.env.HOLON_FAKE_CLIS) return resolve(null)   // tests never start a real claude
  execFile('claude', ['auth', 'status'], { timeout: 15_000 }, (err, out) => resolve(err ? null : parseLoginExpiry(out)))
})

const whenOf = (at: number) => new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
export const askText = (at: number, now: number) =>
  `The Claude login ${at <= now ? 'expired' : 'expires'} ${whenOf(at)}; every Claude seat in every org stops then. Run /login in Claude to renew it.`

export interface LoginDeps {
  status: () => Promise<number | null>                      // login expiry in ms, or null when unreadable
  claim: () => boolean                                      // true when this daemon is the machine's one warner
  ask: (message: string) => string
  clearAsk: (id: string, why: string) => void
  asks: () => { id: string; message: string; open: boolean }[]   // this daemon's owner asks, open or answered; read from saved state, so a restart keeps them
  sentAnywhere: (message: string) => boolean                // true when any org on the machine already posted this text
  now?: () => number
}

export class LoginWatch {
  private next = 0
  private d: LoginDeps
  constructor(d: LoginDeps) { this.d = d }

  // Called every minute by the daemon; reads the status at most every 10.
  async check() {
    const now = (this.d.now ?? Date.now)()
    if (now < this.next) return
    this.next = now + EVERY_MS
    const all = this.d.asks().filter(a => a.message.startsWith(LOGIN_ASK) && !a.message.startsWith(LOST_ASK))
    const mine = all.filter(a => a.open)
    // Six daemons would each start a claude CLI: only the warner, or one holding an ask to close, reads.
    if (!mine.length && !this.d.claim()) return
    const at = await this.d.status().catch(() => null)
    if (at === null) return
    const soon = at - now < WARN_MS
    const want = soon ? askText(at, now) : null
    // The text carries the date and whether it has passed, so a later date, a renewal or the expiry itself closes it.
    for (const a of mine) if (a.message !== want) this.d.clearAsk(a.id, soon ? 'superseded' : 'login renewed')
    // Never repeat text already sent, open or answered: an owner who answered with the date unchanged is not asked again.
    // Every org shares the owner, so another org's ask silences this one too: the warner can move between daemons.
    if (want && !all.some(a => a.message === want) && !this.d.sentAnywhere(want) && this.d.claim()) this.d.ask(want)
  }
}
