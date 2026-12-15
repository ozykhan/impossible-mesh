import { afterAll, beforeEach, expect, test } from "bun:test"
import { type JobId, Signing } from "@impossible-mesh/protocol"
import { Effect, Option } from "effect"
import { HttpServerRequest } from "effect/http"
import { SqlClient } from "effect/sql"
import { Accounts, signUpBucket } from "../src/Accounts.ts"
import { clientAddress } from "../src/Http.ts"
import { JobQueue } from "../src/JobQueue.ts"
import { Ledger } from "../src/Ledger.ts"
import { TREASURY_ACCOUNT_ID } from "../src/Migrations.ts"
import { LedgerSettings } from "../src/Settings.ts"
import { clientFor, expireLease, ledgerSettings, makeNode, makeHarness, reset, signUp } from "./support.ts"

const { run, dispose } = makeHarness()
beforeEach(() => run(reset))
afterAll(dispose)

// The test settings: an account starts with 100 credits, a job costs 10, and
// the network keeps 10% of that, so a node earns 9 and the treasury 1.
const echo = (text: string) => ({ task: "echo", text }) as const

// Every entry the ledger holds for a job, as kind and amount.
const entriesOf = Effect.fnUntraced(function* (jobId: JobId) {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql<{ kind: string; amount: string }>`
    SELECT kind, amount::text AS amount FROM ledger_entries WHERE job_id = ${jobId} ORDER BY id
  `
  return rows.map((row) => [row.kind, Number(row.amount)] as const)
})

const withSettings = (settings: Partial<LedgerSettings>) =>
  Effect.provideService(LedgerSettings, { ...ledgerSettings, ...settings })

test("a new account starts with starter credits", () =>
  run(
    Effect.gen(function* () {
      const { account, client } = yield* signUp
      expect(account.balance).toBe(100)
      expect(yield* client.accounts.balance()).toEqual({ accountId: account.accountId, balance: 100, held: 0 })

      const { entries } = yield* client.accounts.entries()
      expect(entries.map((entry) => [entry.kind, entry.amount, entry.jobId])).toEqual([["faucet", 100, null]])
    })
  ))

test("the price list shows what is really charged", () =>
  run(
    Effect.gen(function* () {
      const client = yield* clientFor("")
      expect(yield* client.prices()).toEqual({
        tasks: [
          { task: "echo", price: 10, per: "job" },
          { task: "image", price: 50, per: "job" },
          { task: "search", price: 20, per: "job" },
          { task: "train", price: 15, per: "step" }
        ],
        loraImagePrice: 80,
        feePercent: 10,
        starterCredits: 100
      })
    })
  ))

test("reading a balance needs an API key", () =>
  run(
    Effect.gen(function* () {
      const stranger = yield* clientFor("im_not-a-real-key")
      expect((yield* stranger.accounts.balance().pipe(Effect.flip))._tag).toBe("Unauthorized")
      expect((yield* stranger.accounts.entries().pipe(Effect.flip))._tag).toBe("Unauthorized")
    })
  ))

test("submitting a job holds its price", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const job = yield* client.jobs.submit({ payload: { input: echo("hello") } })
      expect(job.price).toBe(10)
      expect(job.refunded).toBe(false)

      expect(yield* client.accounts.balance()).toMatchObject({ balance: 90, held: 10 })
      expect(yield* entriesOf(job.id)).toEqual([["hold", -10]])
    })
  ))

test("a delivered job pays the node and the network's fee", () =>
  run(
    Effect.gen(function* () {
      const ledger = yield* Ledger
      const { client } = yield* signUp
      const node = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("hello") } })

      const assignment = yield* node.poll()
      if (!assignment) return expect(assignment).not.toBeNull()
      expect(yield* node.finish(assignment)).toEqual({ earned: 9 })

      // The receipt says what was charged and where it went.
      const done = yield* client.jobs.get({ params: { id: job.id } })
      expect(done.receipt).toMatchObject({ nodeId: node.nodeId, charged: 10, paidToNode: 9, fee: 1 })
      expect(done.refunded).toBe(false)

      // The payer is down the price, and nothing is held any more.
      expect(yield* client.accounts.balance()).toMatchObject({ balance: 90, held: 0 })
      // The node and the treasury have what the payer paid, to the credit.
      expect((yield* node.apiKey).balance).toBe(9)
      expect(yield* ledger.balance(TREASURY_ACCOUNT_ID)).toBe(1)
      expect(yield* entriesOf(job.id)).toEqual([
        ["hold", -10],
        ["earn", 9],
        ["fee", 1]
      ])
    })
  ))

test("a job the account cannot afford is refused with the price and the balance", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { client } = yield* signUp
      // 100 credits buy ten jobs.
      yield* Effect.forEach(Array.from({ length: 10 }), () => client.jobs.submit({ payload: { input: echo("paid") } }))

      const error = yield* client.jobs.submit({ payload: { input: echo("one too many") } }).pipe(Effect.flip)
      expect(error._tag).toBe("InsufficientCredits")
      expect(error).toMatchObject({ price: 10, balance: 0 })

      // Nothing was queued and nothing was charged for the refused job.
      expect(yield* sql`SELECT id FROM jobs`).toHaveLength(10)
      expect(yield* client.accounts.balance()).toMatchObject({ balance: 0, held: 100 })
    })
  ))

test("submissions racing for the last credits cannot overspend", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const results = yield* Effect.forEach(
        Array.from({ length: 12 }),
        () => client.jobs.submit({ payload: { input: echo("race") } }).pipe(Effect.result),
        { concurrency: "unbounded" }
      )
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(10)
      expect(yield* client.accounts.balance()).toMatchObject({ balance: 0, held: 100 })
    })
  ))

test("a job that fails is refunded in full", () =>
  run(
    Effect.gen(function* () {
      const queue = yield* JobQueue
      const { client } = yield* signUp
      const node = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("doomed") } })

      // The test settings allow two attempts. The node lets both leases lapse.
      expect(yield* node.poll()).not.toBeNull()
      yield* expireLease(job.id)
      yield* queue.sweep
      // Back in the queue, the credits are still held.
      expect(yield* client.accounts.balance()).toMatchObject({ balance: 90, held: 10 })

      expect(yield* node.poll()).not.toBeNull()
      yield* expireLease(job.id)
      expect(yield* queue.sweep).toEqual({ requeued: 0, failed: 1, expired: 0, timedOut: 0 })

      const failed = yield* client.jobs.get({ params: { id: job.id } })
      expect(failed.status).toBe("failed")
      expect(failed.refunded).toBe(true)
      expect(failed.receipt).toBeNull()
      expect(yield* client.accounts.balance()).toMatchObject({ balance: 100, held: 0 })
      expect(yield* entriesOf(job.id)).toEqual([
        ["hold", -10],
        ["refund", 10]
      ])
      // The node that never delivered earned nothing.
      expect((yield* node.apiKey).balance).toBe(0)
    })
  ))

test("a job is paid for once, to the node that delivered it", () =>
  run(
    Effect.gen(function* () {
      const queue = yield* JobQueue
      const { client } = yield* signUp
      const quiet = yield* makeNode()
      const awake = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("pass it on") } })

      const first = yield* quiet.poll()
      if (!first) return expect(first).not.toBeNull()
      yield* expireLease(job.id)
      yield* queue.sweep

      const second = yield* awake.poll()
      if (!second) return expect(second).not.toBeNull()
      expect(yield* awake.finish(second)).toEqual({ earned: 9 })

      // The node that lost the lease hands in late, and the node that was
      // paid hands in again. Neither is paid.
      expect((yield* quiet.finish(first).pipe(Effect.flip))._tag).toBe("LeaseLost")
      expect((yield* awake.finish(second).pipe(Effect.flip))._tag).toBe("LeaseLost")

      expect((yield* quiet.apiKey).balance).toBe(0)
      expect((yield* awake.apiKey).balance).toBe(9)
      expect(yield* client.accounts.balance()).toMatchObject({ balance: 90, held: 0 })
      expect(yield* entriesOf(job.id)).toEqual([
        ["hold", -10],
        ["earn", 9],
        ["fee", 1]
      ])
    })
  ))

test("a node spends the credits it earned", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* makeNode()

      // The node serves two jobs and earns 9 credits for each.
      for (const text of ["one", "two"]) {
        yield* client.jobs.submit({ payload: { input: echo(text) } })
        const assignment = yield* node.poll()
        if (!assignment) return expect(assignment).not.toBeNull()
        yield* node.finish(assignment)
      }

      // Its account got no starter credits, only what it earned.
      const key = yield* node.apiKey
      expect(key.balance).toBe(18)
      const spender = yield* clientFor(key.apiKey)
      expect(yield* spender.accounts.balance()).toEqual({ accountId: key.accountId, balance: 18, held: 0 })

      // The key works like any other account's: the node buys a job.
      const bought = yield* spender.jobs.submit({ payload: { input: echo("my own request") } })
      expect(bought.price).toBe(10)
      expect(yield* spender.accounts.balance()).toMatchObject({ balance: 8, held: 10 })
      // It cannot afford a second one.
      expect((yield* spender.jobs.submit({ payload: { input: echo("too much") } }).pipe(Effect.flip))._tag).toBe(
        "InsufficientCredits"
      )

      // Asking again keeps the account and replaces the key.
      const again = yield* node.apiKey
      expect(again.accountId).toBe(key.accountId)
      expect(again.apiKey).not.toBe(key.apiKey)
      expect((yield* spender.accounts.balance().pipe(Effect.flip))._tag).toBe("Unauthorized")
    })
  ))

test("only the node itself can get the key to its account", () =>
  run(
    Effect.gen(function* () {
      const client = yield* clientFor("")
      const node = yield* makeNode()
      const impostor = yield* makeNode()
      const timestamp = Date.now()
      const request = (signature: string) =>
        client.workers.apiKey({ payload: { nodeId: node.nodeId, timestamp, signature } }).pipe(Effect.flip)

      // A key request signed with another node's key.
      const forged = yield* Signing.sign(impostor.privateKey, Signing.apiKeyMessage(timestamp))
      expect((yield* request(forged))._tag).toBe("InvalidSignature")

      // The node's own signature, but on a poll: it cannot be reused to get
      // a key.
      const poll = yield* Signing.sign(node.privateKey, Signing.pollMessage(timestamp))
      expect((yield* request(poll))._tag).toBe("InvalidSignature")
    })
  ))

test("sign-ups from one address are rationed", () =>
  run(
    Effect.gen(function* () {
      const accounts = yield* Accounts
      const home = Option.some("203.0.113.7")
      yield* accounts.create(home)
      yield* accounts.create(home)

      const error = yield* accounts.create(home).pipe(Effect.flip)
      expect(error._tag).toBe("SignUpLimited")
      expect(error.retryAfterSeconds).toBeGreaterThan(0)
      expect(error.retryAfterSeconds).toBeLessThanOrEqual(24 * 60 * 60)

      // Someone else is not affected.
      yield* accounts.create(Option.some("198.51.100.20"))

      // One IPv6 /64 counts as one address, however many addresses it uses.
      yield* accounts.create(Option.some("2001:db8:1:2::1"))
      yield* accounts.create(Option.some("2001:db8:1:2:aaaa:bbbb:cccc:dddd"))
      expect((yield* accounts.create(Option.some("2001:db8:1:2::3")).pipe(Effect.flip))._tag).toBe("SignUpLimited")
      yield* accounts.create(Option.some("2001:db8:1:3::1"))
    }).pipe(withSettings({ signUpsPerAddress: 2 }))
  ))

test("sign-ups are capped in total, and a refused one leaves nothing behind", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const accounts = yield* Accounts
      yield* accounts.create(Option.some("203.0.113.1"))
      yield* accounts.create(Option.some("203.0.113.2"))

      const error = yield* accounts.create(Option.some("203.0.113.3")).pipe(Effect.flip)
      expect(error._tag).toBe("SignUpLimited")
      expect(yield* sql`SELECT id FROM accounts WHERE kind = 'user'`).toHaveLength(2)
      expect(yield* sql`SELECT id FROM ledger_entries WHERE kind = 'faucet'`).toHaveLength(2)
    }).pipe(withSettings({ signUpsInTotal: 2 }))
  ))

test("a sign-up stops counting after a day", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const accounts = yield* Accounts
      const home = Option.some("203.0.113.7")
      yield* accounts.create(home)
      expect((yield* accounts.create(home).pipe(Effect.flip))._tag).toBe("SignUpLimited")

      yield* sql`UPDATE signups SET created_at = created_at - interval '25 hours'`
      yield* accounts.create(home)
      // The old record of the address is gone, not just ignored.
      expect(yield* sql`SELECT id FROM signups`).toHaveLength(1)
    }).pipe(withSettings({ signUpsPerAddress: 1 }))
  ))

test("a rationed sign-up is answered with 429 over HTTP", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const client = yield* clientFor("")
      // The test settings allow 10,000 sign-ups a day. Use them all up.
      yield* sql`
        INSERT INTO signups (address_hash, created_at)
        SELECT 'someone-' || n, now() FROM generate_series(1, 10000) AS n
      `
      const error = yield* client.accounts.create().pipe(Effect.flip)
      expect(error._tag).toBe("SignUpLimited")
      expect(error).toMatchObject({ retryAfterSeconds: expect.any(Number) })
    })
  ))

test("sign-ups are counted per IPv4 address or IPv6 /64", () => {
  expect(signUpBucket(Option.some("203.0.113.7"))).toBe("203.0.113.7")
  expect(signUpBucket(Option.some(" 203.0.113.7 "))).toBe("203.0.113.7")
  // An IPv4 connection on a dual-stack socket.
  expect(signUpBucket(Option.some("::ffff:203.0.113.7"))).toBe("203.0.113.7")
  expect(signUpBucket(Option.some("2001:db8:1:2:aaaa:bbbb:cccc:dddd"))).toBe("2001:db8:1:2::/64")
  expect(signUpBucket(Option.some("not an address"))).toBe("unknown")
  expect(signUpBucket(Option.none())).toBe("unknown")
})

test("the caller's address comes from the proxy's header only when one is configured", () => {
  const request = HttpServerRequest.fromWeb(
    new Request("http://coordinator.test/accounts", { method: "POST", headers: { "x-real-ip": "203.0.113.7" } })
  ).modify({ remoteAddress: Option.some("100.64.0.2") })

  // Nothing configured: a header anyone can send is not believed.
  expect(clientAddress(request, Option.none())).toEqual(Option.some("100.64.0.2"))
  expect(clientAddress(request, Option.some("x-real-ip"))).toEqual(Option.some("203.0.113.7"))
  // The configured header is missing, so fall back to the connection.
  expect(clientAddress(request, Option.some("cf-connecting-ip"))).toEqual(Option.some("100.64.0.2"))
})

test("ledger entries cannot be changed or removed", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* signUp
      expect((yield* sql`UPDATE ledger_entries SET amount = 1000000`.pipe(Effect.flip))._tag).toBe("SqlError")
      expect((yield* sql`DELETE FROM ledger_entries`.pipe(Effect.flip))._tag).toBe("SqlError")
      expect(yield* sql`SELECT id FROM ledger_entries`).toHaveLength(1)
    })
  ))

test("the database refuses to pay or refund a job twice", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { account, client } = yield* signUp
      const node = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("once") } })
      const assignment = yield* node.poll()
      if (!assignment) return expect(assignment).not.toBeNull()
      yield* node.finish(assignment)

      // Whatever the code does, a job that paid out cannot also be refunded,
      // and cannot pay out again.
      const add = (kind: string, amount: number) => sql`
        INSERT INTO ledger_entries (account_id, kind, amount, job_id, created_at)
        VALUES (${account.accountId}, ${kind}, ${amount}, ${job.id}, now())
      `
      expect((yield* add("refund", 10).pipe(Effect.flip))._tag).toBe("SqlError")
      expect((yield* add("earn", 9).pipe(Effect.flip))._tag).toBe("SqlError")
      expect((yield* add("hold", -10).pipe(Effect.flip))._tag).toBe("SqlError")
    })
  ))

test("an account's entries come newest first, past the ninth", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      // The starter credits pay for ten jobs, so the account has eleven
      // entries: ids 10 and 11 sort before 9 if they are compared as text.
      for (let i = 0; i < 10; i++) yield* client.jobs.submit({ payload: { input: echo(`job ${i}`) } })

      const { entries } = yield* client.accounts.entries()
      expect(entries).toHaveLength(11)
      const ids = entries.map((entry) => entry.id)
      expect(ids).toEqual([...ids].sort((a, b) => b - a))
      expect(entries.at(-1)?.kind).toBe("faucet")
    })
  ))
