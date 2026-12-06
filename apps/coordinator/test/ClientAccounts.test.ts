import { afterAll, beforeEach, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Accounts } from "../src/Accounts.ts"
import { Ledger } from "../src/Ledger.ts"
import { TREASURY_ACCOUNT_ID } from "../src/Migrations.ts"
import { type ClientAccount, ClientAccountsFromString } from "../src/Settings.ts"
import { clientFor, makeHarness, makeNode, reset } from "./support.ts"

const { run, dispose } = makeHarness()
beforeEach(() => run(reset))
afterAll(dispose)

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")

const darkroomKey = "im_darkroom-test-key"
const darkroom = (grant: number, apiKey: string = darkroomKey): ClientAccount => ({
  name: "darkroom",
  apiKeySha256: sha256(apiKey),
  grant
})

const echo = (text: string) => ({ task: "echo", text }) as const

const provision = (clients: ReadonlyArray<ClientAccount>) =>
  Effect.flatMap(Accounts, (a) => a.provisionClients(clients))

test("a client account gets its key and its grant, once", () =>
  run(
    Effect.gen(function* () {
      const first = yield* provision([darkroom(1_000_000_000)])
      expect(first.revoked).toEqual([])
      expect(first.clients).toHaveLength(1)
      const [made] = first.clients
      expect(made).toMatchObject({
        name: "darkroom",
        added: 1_000_000_000,
        granted: 1_000_000_000,
        balance: 1_000_000_000
      })

      const client = yield* clientFor(darkroomKey)
      expect(yield* client.accounts.balance()).toEqual({ accountId: made!.accountId, balance: 1_000_000_000, held: 0 })
      const { entries } = yield* client.accounts.entries()
      expect(entries.map((entry) => [entry.kind, entry.amount])).toEqual([["grant", 1_000_000_000]])

      // Starting again with the same settings grants nothing more.
      const again = yield* provision([darkroom(1_000_000_000)])
      expect(again.clients[0]).toEqual({ ...made!, added: 0 })
      expect((yield* client.accounts.entries()).entries).toHaveLength(1)
    })
  ))

test("raising the grant adds the difference, and lowering it takes nothing back", () =>
  run(
    Effect.gen(function* () {
      yield* provision([darkroom(1000)])
      const raised = yield* provision([darkroom(5000)])
      expect(raised.clients[0]).toMatchObject({ added: 4000, granted: 5000, balance: 5000 })

      const lowered = yield* provision([darkroom(10)])
      expect(lowered.clients[0]).toMatchObject({ added: 0, granted: 5000, balance: 5000 })
    })
  ))

test("a client's jobs are paid for like anyone's: the node earns and the treasury keeps its fee", () =>
  run(
    Effect.gen(function* () {
      const ledger = yield* Ledger
      yield* provision([darkroom(1_000_000)])
      const client = yield* clientFor(darkroomKey)
      const node = yield* makeNode()

      const job = yield* client.jobs.submit({ payload: { input: echo("from darkroom"), clientRef: "creation-1" } })
      expect(yield* client.accounts.balance()).toMatchObject({ balance: 1_000_000 - 10, held: 10 })

      const assignment = yield* node.poll()
      expect(assignment?.jobId).toBe(job.id)
      yield* node.finish(assignment!)

      const done = yield* client.jobs.get({ params: { id: job.id } })
      expect(done.receipt).toMatchObject({ charged: 10, paidToNode: 9, fee: 1 })
      expect(yield* ledger.balance(yield* Effect.flatMap(Accounts, (a) => a.ofNode(node.nodeId)))).toBe(9)
      expect(yield* ledger.balance(TREASURY_ACCOUNT_ID)).toBe(1)
      expect(yield* client.accounts.balance()).toMatchObject({ balance: 1_000_000 - 10, held: 0 })
    })
  ))

test("a new key replaces the old one, and a client taken out of the settings loses its key", () =>
  run(
    Effect.gen(function* () {
      const first = yield* provision([darkroom(500)])
      const rotated = yield* provision([darkroom(500, "im_darkroom-new-key")])
      expect(rotated.clients[0]).toEqual({ ...first.clients[0]!, added: 0 })

      const oldKey = yield* clientFor(darkroomKey)
      expect((yield* oldKey.accounts.balance().pipe(Effect.flip))._tag).toBe("Unauthorized")
      const newKey = yield* clientFor("im_darkroom-new-key")
      expect((yield* newKey.accounts.balance()).balance).toBe(500)

      const removed = yield* provision([])
      expect(removed).toEqual({ clients: [], revoked: ["darkroom"] })
      expect((yield* newKey.accounts.balance().pipe(Effect.flip))._tag).toBe("Unauthorized")

      // Listed again, it is the same account with the same credits.
      const back = yield* provision([darkroom(500, "im_darkroom-new-key")])
      expect(back.clients[0]).toEqual({ ...first.clients[0]!, added: 0 })
      expect((yield* newKey.accounts.balance()).balance).toBe(500)
    })
  ))

test("the status report counts client grants apart from starter credits", () =>
  run(
    Effect.gen(function* () {
      yield* provision([darkroom(2_000_000), { name: "other-app", apiKeySha256: sha256("im_other"), grant: 300 }])
      const anyone = yield* clientFor("")
      yield* anyone.accounts.create()
      const { credits } = yield* anyone.status()
      expect(credits).toMatchObject({
        issued: 100,
        granted: 2_000_300,
        userBalances: 100,
        users: 1,
        clientBalances: 2_000_300,
        clients: 2
      })
    })
  ))

const decodeClients = Schema.decodeUnknownResult(ClientAccountsFromString)

test("CLIENT_ACCOUNTS lists clients as NAME:KEY_SHA256:GRANT", () => {
  const hash = sha256("im_x")
  const parsed = decodeClients(`darkroom:${hash}:1000000000, other-app:${hash}:0`)
  expect(parsed._tag).toBe("Success")
  if (parsed._tag === "Success") {
    expect(parsed.success).toEqual([
      { name: "darkroom", apiKeySha256: hash, grant: 1_000_000_000 },
      { name: "other-app", apiKeySha256: hash, grant: 0 }
    ])
  }
  expect(decodeClients("")).toMatchObject({ _tag: "Success", success: [] })

  // A plain key instead of its hash, a bad name, a missing grant, the same
  // name twice.
  for (const bad of [
    "darkroom:im_x:100",
    `Darkroom:${hash}:100`,
    `darkroom:${hash}`,
    `darkroom:${hash}:1.5`,
    `darkroom:${hash}:1,darkroom:${hash}:2`
  ]) {
    expect(decodeClients(bad)._tag).toBe("Failure")
  }
})
