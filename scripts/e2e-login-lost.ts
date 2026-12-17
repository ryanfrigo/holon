// End-to-end proof that a seat which lost its Claude login is caught: restarted when the machine
// login is still good, one owner ask naming every seat when it is not, and all of them back once
// the owner renews it. Seats are shells running a fake claude that prints the 12-06 screen; the
// login status is injected, so no real claude starts and no real org home is touched.
//
//   node scripts/e2e-login-lost.ts
process.env.HOLON_FAKE_CLIS = '1'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon, serve, MCP_ENTRY } from '../packages/core/src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'holon-login-lost-')), home = join(root, 'home'), work = join(root, 'work')
mkdirSync(home); mkdirSync(work)
// What a Claude seat drew on 12-06 09:08Z, then it sat at its prompt.
const fake = join(root, 'fake-claude')
writeFileSync(fake, `#!/bin/sh\nprintf '⏺ Checking the deploy\\n  ⎿  Login reached its time limit · Please run /login\\n\\n❯ \\n'\nexec cat >/dev/null\n`)
chmodSync(fake, 0o755)

const DAY = 24 * 3600_000
let status: number | null = Date.now() + 30 * DAY
const sock = join(home, 'holon.sock')
const h = new Holon({ home, socketPath: sock, mcpEntry: MCP_ENTRY, loginExpiry: async () => status })
const server = await serve(h, sock)
const results: [string, boolean][] = []
const check = (name: string, ok: boolean) => { results.push([name, ok]); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`) }
const term = (id: string) => (h as any).entry(id).term
const lose = async (id: string) => { await h.type(null, id, fake); await h.wait(null, id, 1500, 15_000) }
const asks = () => h.listEscalations().filter(e => e.from === 'holon')
const open = () => asks().filter(e => e.status === 'open')
const heals = () => h.recentActions().filter(a => a.action === 'heal' && a.args.issue === 'login')
const stuck = () => h.list().reduce((n, x) => n + (x.record?.stuck ?? 0), 0)

const dir = h.create({ label: 'Director', cli: 'claude', cwd: work, lead: true })
const seats = ['Design', 'Marketing', 'Sales'].map(label => h.create({ label, cli: 'claude', cwd: work, parentId: dir.id }))
const codex = h.create({ label: 'Needle Review', cli: 'codex', cwd: work, parentId: dir.id })
for (const s of [dir, ...seats, codex]) await h.wait(null, s.id, 1000, 15_000)
let t = Date.now()

// 1. The machine login is good: the seat is restarted on it, nobody is asked.
const before = term(seats[0].id)
await lose(seats[0].id)
await h.heal(t += 60_000, false)
check('login still valid: the logged-out seat is restarted (new process, same id)', term(seats[0].id) !== before && h.list().some(n => n.id === seats[0].id))
check('login still valid: heal issue=login logged once, no owner ask', heals().length === 1 && open().length === 0)

// 2. The machine login is gone: one ask naming every seat, none restarted, nothing counted as stuck.
status = null
const terms = seats.map(s => term(s.id))
for (const s of seats) await lose(s.id)
await lose(codex.id)
await h.heal(t += 30 * 60_000, false)
check('login gone: exactly one owner ask', open().length === 1)
check('login gone: the ask names Design, Marketing and Sales and says /login', /Design, Marketing, Sales/.test(open()[0]?.message ?? '') && /\/login/.test(open()[0]?.message ?? ''))
check('login gone: no seat restarted while there is no login to restart on', seats.every((s, i) => term(s.id) === terms[i]))
await h.heal(t += 30 * 60_000, false); await h.heal(t += 30 * 60_000, false)
check('still gone an hour later: no second ask', asks().length === 1)
check('the Codex seat with the same text is left alone', !heals().some(a => a.target === codex.id))
check('record.stuck stays 0 for every seat', stuck() === 0)

// 3. The owner runs /login: every affected seat comes back and the ask closes.
await h.checkLogin(t += 11 * 60_000)
check('unreadable status: nothing restarted yet', seats.every((s, i) => term(s.id) === terms[i]))
status = Date.now() + 30 * DAY
await h.checkLogin(t += 11 * 60_000)
check('login renewed: all three seats restarted', seats.every((s, i) => term(s.id) !== terms[i]))
check('login renewed: the ask is closed "login renewed"', open().length === 0 && asks()[0]?.answer === 'login renewed')
for (const s of seats) await h.wait(null, s.id, 1000, 15_000)
const n = heals().length
await h.heal(t += 30 * 60_000, false)
check('restarted seats no longer show the login screen', heals().length === n)

// 4. The first expiry warning now comes 7 days ahead, not 48 h.
const home2 = join(root, 'home2'); mkdirSync(home2)
const h2 = new Holon({ home: home2, socketPath: join(home2, 'holon.sock'), mcpEntry: MCP_ENTRY, loginExpiry: async () => Date.now() + 6 * DAY })
await h2.checkLogin()
check('an expiry 6 days out raises the login warning', h2.listEscalations().some(e => e.status === 'open' && /expires/.test(e.message)))
h2.shutdown()

// 5. Review findings: a nudge, a restart and a second loss each leave exactly one open ask.
const home3 = join(root, 'home3'); mkdirSync(home3)
let status3: number | null = null
const mk3 = () => new Holon({ home: home3, socketPath: join(home3, 'holon.sock'), mcpEntry: MCP_ENTRY, loginExpiry: async () => status3 })
let h3 = mk3()
const open3 = () => h3.listEscalations().filter(e => e.from === 'holon' && e.status === 'open')
const dir3 = h3.create({ label: 'Director', cli: 'claude', cwd: work, lead: true })
const design3 = h3.create({ label: 'Design', cli: 'claude', cwd: work, parentId: dir3.id })
for (const s of [dir3, design3]) await h3.wait(null, s.id, 1000, 15_000)
await h3.type(null, design3.id, fake); await h3.wait(null, design3.id, 1500, 15_000)
t = Date.now()
await h3.heal(t + 60_000, false)
await h3.type(null, design3.id, 'You have unmet goals and no one working. Read the goals and staff them.')
await h3.heal(Date.now(), false)
check('a nudge typed into the lost seat leaves the ask open', open3().length === 1 && !open3()[0].answer)
for (const m of [25, 50, 75, 120]) await h3.heal(t + m * 60_000, false)
check('two hours of heals after the nudge: still one ask, none closed', open3().length === 1 && h3.listEscalations().length === 1)
await h3.shutdown('restart')
h3 = mk3(); await h3.restore()
await h3.wait(null, design3.id, 1000, 15_000)
t = Date.now()
for (const m of [0, 1, 30, 60]) await h3.heal(t + m * 60_000, false)
check('a daemon restart keeps the ask open, not "login renewed"', open3().length === 1 && h3.listEscalations().length === 1)
const t3 = (h3 as any).entry(design3.id).term
status3 = Date.now() + 30 * DAY
await h3.checkLogin(t + 61 * 60_000)
check('after the restart, a renewal restarts the seat and closes the ask', (h3 as any).entry(design3.id).term !== t3 && open3().length === 0 && h3.listEscalations()[0].answer === 'login renewed')
await h3.wait(null, design3.id, 1000, 15_000)
status3 = null
await h3.type(null, design3.id, fake); await h3.wait(null, design3.id, 1500, 15_000)
await h3.heal(t + 31 * DAY, false)
check('the same seat losing its login again later raises a new ask', open3().length === 1 && h3.listEscalations().length === 2)

// 6. Quoting the text or sitting at a permission prompt over it is not a lost login.
const quote = join(root, 'fake-quote'), prompt = join(root, 'fake-prompt')
writeFileSync(quote, `#!/bin/sh\nprintf "⏺ The six seats all show 'Login reached its time limit · Please run /login', so I asked the owner.\\n\\n❯ \\n"\nexec cat >/dev/null\n`)
writeFileSync(prompt, `#!/bin/sh\nprintf "⏺ Update(test.ts)\\n  12 +const LOST = 'Login reached its time limit · Please run /login'\\n Do you want to proceed?\\n ❯ 1. Yes\\n   2. No\\n"\nexec cat >/dev/null\n`)
chmodSync(quote, 0o755); chmodSync(prompt, 0o755)
const quoter = h3.create({ label: 'Quoter', cli: 'claude', cwd: work, parentId: dir3.id })
const editor = h3.create({ label: 'Editor', cli: 'claude', cwd: work, parentId: dir3.id })
for (const [s, f] of [[quoter, quote], [editor, prompt]] as const) { await h3.wait(null, s.id, 1000, 15_000); await h3.type(null, s.id, f); await h3.wait(null, s.id, 1500, 15_000) }
const acted = await h3.heal(t + 32 * DAY, false)
check('a seat quoting the text is not taken for a lost login', !acted.some(a => a.id === quoter.id))
check('a seat at a permission prompt over the text gets the prompt rule, not a restart', acted.find(a => a.id === editor.id)?.finding.issue === 'stuck-prompt')
h3.shutdown()

// 7. An expired login: the login watch and heal raise one ask between them.
const home4 = join(root, 'home4'); mkdirSync(home4)
const h4 = new Holon({ home: home4, socketPath: join(home4, 'holon.sock'), mcpEntry: MCP_ENTRY, loginExpiry: async () => Date.now() - 60_000 })
const s4 = h4.create({ label: 'Director', cli: 'claude', cwd: work, lead: true })
await h4.wait(null, s4.id, 1000, 15_000)
await h4.type(null, s4.id, fake); await h4.wait(null, s4.id, 1500, 15_000)
await h4.heal(Date.now() + 60_000, false); await h4.checkLogin()
check('an expired login and a lost seat give one owner ask, not two', h4.listEscalations().filter(e => e.status === 'open').length === 1)
h4.shutdown()

const ok = results.every(([, pass]) => pass)
console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL')
h.shutdown(); server.close()
process.exit(ok ? 0 : 1)
