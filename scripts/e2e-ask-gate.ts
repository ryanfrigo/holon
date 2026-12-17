// End-to-end proof of fewer, better owner asks, through the real daemon socket and the real MCP server.
//
//   node scripts/e2e-ask-gate.ts
//
// A private Holon (temp HOLON_HOME, fake CLIs: every seat is /bin/sh, no model runs) starts an
// autopilot directive. The Director's escalate goes through the same MCP process a model's tool
// call does. The gate reads the class, not the message: the five asks from one private org its rule 15
// covered are refused when sent with no class, and all five reach the owner when labelled with the
// class a model would pick (four honestly fit one). So the gate stops unlabelled asks; it does not stop
// a labelled one the org could have decided. A council "Ask the human" proposal meets the same gate.
// Then power: sleep and low battery above 15% are notices, under 15% on battery is the one power ask.
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = mkdtempSync(join(tmpdir(), 'holon-ask-gate-'))
const home = join(root, 'home'), work = join(root, 'work')
for (const d of [home, work]) mkdirSync(d, { recursive: true })
process.env.HOLON_HOME = home
process.env.HOLON_FAKE_CLIS = '1'
const { Holon, serve, MCP_ENTRY } = await import('../packages/core/src/index.ts')
const { HolonClient } = await import('../packages/core/src/client.ts')
console.log(`root: ${root}`)

let power: { source: 'ac' | 'battery'; pct: number } = { source: 'ac', pct: 90 }
const sock = join(home, 'holon.sock')
const h = new Holon({ home, socketPath: sock, mcpEntry: MCP_ENTRY, power: async () => power, caffeinate: () => ({ stop() {} }) })
const server = await serve(h, sock)
const dir = await h.startDirective('Sell window stickers to dealers.', work)
const mcp = new Client({ name: 'e2e', version: '0' })
await mcp.connect(new StdioClientTransport({
  command: process.execPath, args: [MCP_ENTRY],
  env: { ...process.env as Record<string, string>, HOLON_TERMINAL_ID: dir.id, HOLON_SOCKET: sock },
}))
const escalate = async (args: Record<string, unknown>) => {
  const r = await mcp.callTool({ name: 'escalate', arguments: { kind: 'need', blocks: 'none', ...args } }) as { isError?: boolean; content: { text: string }[] }
  return { refused: !!r.isError, text: r.content[0].text }
}
const ownerAsks = () => h.listEscalations().filter(e => e.from !== 'holon' && e.to === null)

const results: [string, boolean][] = []
const check = (name: string, ok: boolean) => { results.push([name, ok]); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`) }

check('the directive runs on autopilot', h.getDirective()?.autopilot === true)

// The five asks from one private org the org could decide under its own rule 15, shortened, with no class.
const rule15 = [
  { id: 'esc-1b32', message: 'What head office address goes on Stripe Tax?' },
  { id: 'esc-8af2', message: 'Resume outbound of the approved kind, and build the dealer link early?' },
  { id: 'esc-b445', message: 'Dealer button at $99, 14-day trial, and a $59 tier?' },
  { id: 'esc-ae93', message: 'Two /privacy lines: ok to ship?' },
  { id: 'esc-24b4', message: 'Privacy line for the paid key on /api/watch/check?' },
]
const refusals = await Promise.all(rule15.map(a => escalate({ message: a.message })))
check('5 of 5 rule-15 asks sent with no class are refused', refusals.every(r => r.refused))
check('the refusal lists the owner-only classes', refusals.every(r => /money .*new-mail .*secret .*delete .*identity .*directive .*owner-access/s.test(r.text)))
check('the refusal says decide it under your rules or ask Security, and that the classes stay owner-only',
  refusals.every(r => /decide it under your rules \(CULTURE\.md, KB rulings\)/.test(r.text) && /Security/.test(r.text) && /stay owner-only/.test(r.text)))
const other = await escalate({ message: 'Dealer button at $99?', ownerClass: 'other', notCovered: 'pricing' })
check('class "other" is refused', other.refused)
const noLine = await escalate({ message: 'ADMIN_KEY on the staging Worker', ownerClass: 'secret' })
check('a class with no notCovered line is refused', noLine.refused && /notCovered/.test(noLine.text))
check('no refused ask reached the owner', ownerAsks().length === 0)

const sent = await escalate({ message: 'Set ADMIN_KEY on the staging Worker?', ownerClass: 'secret', notCovered: 'rules 4 and 25c cover rotating a secret, not creating one' })
check('an owner-only ask with its class and line reaches the owner', !sent.refused && ownerAsks().length === 1)
const saved = JSON.parse(readFileSync(join(home, 'escalations.json'), 'utf8')) as { ownerClass?: string; notCovered?: string }[]
check('the class and the line are saved on the escalation', saved.length === 1 && saved[0].ownerClass === 'secret' && /rules 4 and 25c/.test(saved[0].notCovered ?? ''))

// The same five with the class each one plausibly fits: the gate cannot tell them from real owner asks.
const labelled: Record<string, string> = { 'esc-1b32': 'identity', 'esc-8af2': 'new-mail', 'esc-b445': 'money', 'esc-ae93': 'identity', 'esc-24b4': 'identity' }
const through = await Promise.all(rule15.map(a => escalate({ message: a.message, ownerClass: labelled[a.id], notCovered: 'rule 15 does not name this case' })))
check('the same 5 labelled with a fitting class all reach the owner (the gate does not judge the message)', through.every(r => !r.refused) && ownerAsks().length === 6)

// A council that votes to ask the human meets the same gate, at propose time.
const [co] = await h.seatCouncil(['codex'])
const propose = (args: Record<string, unknown>) =>
  mcp.callTool({ name: 'propose', arguments: { title: 'Ask the human for: a $3/month mailbox', rationale: 'email pilot', ...args } }) as Promise<{ isError?: boolean; content: { text: string }[] }>
const unlabelled = await propose({})
check('an "Ask the human" proposal with no class is refused before any vote', !!unlabelled.isError && /owner-only class/.test(unlabelled.content[0].text) && (h.getDirective()!.proposals ?? []).length === 0)
const pending = propose({ ownerClass: 'money', notCovered: 'no rule lets the org start a subscription' })
while (!(h.getDirective()!.proposals ?? []).length) await new Promise(r => setTimeout(r, 50))
h.vote(co.id, h.getDirective()!.proposals![0].id, 'yes', 'needed')
await pending
const voted = ownerAsks().find(e => /mailbox/.test(e.message))
check('a passed one reaches the owner with its class and line', voted?.ownerClass === 'money' && voted.notCovered === 'no rule lets the org start a subscription')

// Power, through the socket the desktop app uses.
const client = await HolonClient.connect(sock)
const machineAsks = () => h.listEscalations().filter(e => e.from === 'holon')
const notices = (name: string) => h.recentActions().filter(a => a.action === name).length
await h.checkAwake()                       // publishes the running seat count, takes the warner lock
await client.call('system_suspend', { reason: 'lid closed or system sleep' })
check('a sleep is a notice, not an owner ask', notices('sleeping') === 1 && machineAsks().length === 0)
await client.call('system_resume', { sleptMs: 30 * 60_000 })
power = { source: 'battery', pct: 60 }
await h.checkAwake()
await client.call('system_suspend', { reason: 'screen locked on battery', lock: true })
check('a lock on battery is a notice, not an owner ask', notices('sleeping') === 2 && machineAsks().length === 0)
power = { source: 'battery', pct: 18 }
await h.checkAwake(); await h.checkAwake()
check('battery at 18% is a notice, not an owner ask', notices('low_battery') === 1 && machineAsks().length === 0)
power = { source: 'battery', pct: 14 }
await h.checkAwake(); await h.checkAwake()
check('battery at 14% on battery is one owner ask', notices('low_battery') === 2 && machineAsks().filter(e => e.status === 'open').length === 1)
power = { source: 'ac', pct: 14 }
await h.checkAwake()
check('plugging in closes that ask', machineAsks().every(e => e.status === 'answered'))

const ok = results.every(([, pass]) => pass)
console.log(`\n${results.filter(([, p]) => p).length}/${results.length} checks passed`)
console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL')
await mcp.close(); client.close?.(); h.shutdown(); server.close()
process.exit(ok ? 0 : 1)
