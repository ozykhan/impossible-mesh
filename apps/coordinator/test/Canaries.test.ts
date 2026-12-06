import { afterAll, beforeEach, expect, test } from "bun:test"
import type { Assignment, JobId, SearchOutput } from "@impossible-mesh/protocol"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { Ledger } from "../src/Ledger.ts"
import { TREASURY_ACCOUNT_ID } from "../src/Migrations.ts"
import { canarySearches, canarySteps } from "../src/Verification.ts"
import { clientFor, imageOutputFor, makeHarness, makeNode, makePicture, makePng, reset, signUp } from "./support.ts"

// Nothing is re-run here, so every check is a canary. A node is slashed 100
// credits for each failed check and banned at the second.
const { run, dispose } = makeHarness()
beforeEach(() => run(reset))
afterAll(dispose)

const echo = (text: string) => ({ task: "echo", text }) as const

const entriesOf = Effect.fnUntraced(function* (jobId: JobId) {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql<{ kind: string; amount: string }>`
    SELECT kind, amount::text AS amount FROM ledger_entries WHERE job_id = ${jobId} ORDER BY id
  `
  return rows.map((row) => [row.kind, Number(row.amount)] as const)
})

const purposeOf = Effect.fnUntraced(function* (jobId: JobId) {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql<{ purpose: string }>`SELECT purpose FROM jobs WHERE id = ${jobId}`
  return rows[0]?.purpose
})

const required = <A>(value: A | null | undefined): A => {
  expect(value).toBeDefined()
  expect(value).not.toBeNull()
  return value as A
}

// Hand in the echo canary's text backwards, as a cheat would.
const garble = (node: Effect.Success<ReturnType<typeof makeNode>>, assignment: Assignment) =>
  assignment.input.task === "echo"
    ? node.hand(assignment, { task: "echo", text: `${assignment.input.text}!` })
    : Effect.die(new Error("not an echo job"))

test("a new node gets a canary before any client job, and passing it lets the node work", () =>
  run(
    Effect.gen(function* () {
      const ledger = yield* Ledger
      const anyone = yield* clientFor("")
      const { client } = yield* signUp
      const job = yield* client.jobs.submit({ payload: { input: echo("hello") } })
      const node = yield* makeNode({ tasks: ["echo"] }, { standing: "new" })

      const canary = required(yield* node.poll())
      expect(canary.jobId).not.toBe(job.id)
      expect(canary.input.task).toBe("echo")
      expect(yield* purposeOf(canary.jobId)).toBe("canary")
      expect((yield* anyone.network()).nodes[0]?.standing).toBe("probation")

      // A canary pays like any job, and the network pays for it.
      expect(yield* node.finish(canary)).toEqual({ earned: 9 })
      expect(yield* entriesOf(canary.jobId)).toEqual([
        ["hold", -10],
        ["earn", 9],
        ["fee", 1]
      ])
      expect(yield* ledger.balance(TREASURY_ACCOUNT_ID)).toBe(-9)

      const report = yield* anyone.node({ params: { id: node.nodeId } })
      expect(report).toMatchObject({ standing: "active", strikes: 0, passed: 1, failed: 0, jobsDone: 1, balance: 9 })
      const { checks } = yield* anyone.checks({ query: {} })
      expect(checks).toHaveLength(1)
      expect(checks[0]).toMatchObject({
        jobId: canary.jobId,
        nodeId: node.nodeId,
        task: "echo",
        kind: "canary",
        outcome: "passed",
        slashed: 0,
        standing: "active"
      })

      // Now it gets the client's job.
      expect((yield* node.poll())?.jobId).toBe(job.id)
    })
  ))

test("a node that fails a canary is slashed and quarantined, and banned when it fails again", () =>
  run(
    Effect.gen(function* () {
      const ledger = yield* Ledger
      const anyone = yield* clientFor("")
      const { client } = yield* signUp
      const job = yield* client.jobs.submit({ payload: { input: echo("hello") } })
      const node = yield* makeNode({ tasks: ["echo"] }, { standing: "new" })

      // The node is paid as for any job, so it cannot tell a canary from one.
      const first = required(yield* node.poll())
      expect(yield* garble(node, first)).toEqual({ earned: 9 })
      // Then it is slashed, and the network gets back what it paid.
      expect(yield* entriesOf(first.jobId)).toEqual([
        ["hold", -10],
        ["earn", 9],
        ["fee", 1],
        ["slash", -100],
        ["refund", 10]
      ])
      expect(yield* ledger.balance(TREASURY_ACCOUNT_ID)).toBe(1)
      expect(yield* anyone.node({ params: { id: node.nodeId } })).toMatchObject({
        standing: "quarantined",
        strikes: 1,
        failed: 1,
        balance: -91
      })

      // In quarantine it still only gets canaries.
      const second = required(yield* node.poll())
      expect(second.jobId).not.toBe(job.id)
      expect(yield* purposeOf(second.jobId)).toBe("canary")
      yield* garble(node, second)

      expect(yield* anyone.node({ params: { id: node.nodeId } })).toMatchObject({
        standing: "banned",
        strikes: 2,
        failed: 2,
        balance: -182
      })
      const error = yield* node.poll().pipe(Effect.flip)
      expect(error._tag).toBe("NodeBanned")

      const { checks } = yield* anyone.checks({ query: { nodeId: node.nodeId } })
      expect(checks.map((check) => [check.outcome, check.slashed, check.standing, check.detail])).toEqual([
        ["failed", 100, "banned", "The text differs"],
        ["failed", 100, "quarantined", "The text differs"]
      ])
      // The client's job was never given to the node.
      expect((yield* client.jobs.get({ params: { id: job.id } })).status).toBe("queued")
    })
  ))

test("a node in quarantine that passes a canary goes back to work, and its strike stays", () =>
  run(
    Effect.gen(function* () {
      const anyone = yield* clientFor("")
      const node = yield* makeNode({ tasks: ["echo"] }, { standing: "new" })
      yield* garble(node, required(yield* node.poll()))
      yield* node.finish(required(yield* node.poll()))
      expect(yield* anyone.node({ params: { id: node.nodeId } })).toMatchObject({ standing: "active", strikes: 1 })
    })
  ))

test("an active node is due a canary now and then, and gets it before client jobs", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { client } = yield* signUp
      const node = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("hello") } })
      yield* sql`UPDATE nodes SET last_canary_at = now() - interval '2 hours' WHERE id = ${node.nodeId}`

      const canary = required(yield* node.poll())
      expect(yield* purposeOf(canary.jobId)).toBe("canary")
      yield* node.finish(canary)
      expect((yield* node.poll())?.jobId).toBe(job.id)
    })
  ))

const imageNode = (standing: "new" | "active" = "new") =>
  makeNode(
    { tasks: ["image"], models: [{ task: "image", name: "flux2-klein-4b" }], device: "Test Mac, 32 GB" },
    { standing }
  )

test("an image canary learns its answer when two nodes agree, and catches a node that sends noise", () =>
  run(
    Effect.gen(function* () {
      const anyone = yield* clientFor("")
      const first = yield* imageNode()
      const second = yield* imageNode()
      const cheat = yield* imageNode()

      // Nobody knows what the image should look like yet.
      const a = required(yield* first.poll())
      expect(a.input).toMatchObject({
        task: "image",
        model: "flux2-klein-4b",
        steps: canarySteps,
        width: 256,
        height: 256
      })
      const seed = a.input.task === "image" ? (a.input.seed ?? 0) : 0
      const picture = makePicture(256, 256, seed)
      yield* first.hand(a, imageOutputFor(a.input, picture), picture)
      expect((yield* anyone.node({ params: { id: first.nodeId } })).standing).toBe("probation")
      // One canary at a time: the first node waits for another to agree.
      expect(yield* first.poll()).toBeNull()

      // The next node gets the same canary, makes nearly the same picture, and
      // both pass.
      const b = required(yield* second.poll())
      expect(b.input).toEqual(a.input)
      const drifted = makePicture(256, 256, seed, 0.05)
      yield* second.hand(b, imageOutputFor(b.input, drifted), drifted)
      expect((yield* anyone.node({ params: { id: first.nodeId } })).standing).toBe("active")
      expect((yield* anyone.node({ params: { id: second.nodeId } })).standing).toBe("active")

      // Now the canary has a known answer, and noise does not match it.
      const c = required(yield* cheat.poll())
      expect(c.input).toEqual(a.input)
      const noise = makePng(256, 256)
      yield* cheat.hand(c, imageOutputFor(c.input, noise), noise)
      const { checks } = yield* anyone.checks({ query: {} })
      expect(checks.map((check) => [check.nodeId, check.outcome, check.standing])).toEqual([
        [cheat.nodeId, "failed", "quarantined"],
        [second.nodeId, "passed", "active"],
        [first.nodeId, "passed", "active"]
      ])
      expect(checks[0]?.detail).toMatch(/^\d+ of 64 bits of the perceptual hash differ from the reference, over the 16/)
    })
  ))

const makeDue = Effect.fnUntraced(function* (...nodes: ReadonlyArray<{ readonly nodeId: string }>) {
  const sql = yield* SqlClient.SqlClient
  for (const node of nodes) {
    yield* sql`UPDATE nodes SET last_canary_at = now() - interval '2 hours' WHERE id = ${node.nodeId}`
  }
})

test("two nodes due a canary at once share one image canary, so they can agree on it", () =>
  run(
    Effect.gen(function* () {
      const anyone = yield* clientFor("")
      const first = yield* imageNode("active")
      const second = yield* imageNode("active")
      yield* makeDue(first, second)

      const a = required(yield* first.poll())
      // The first node has not finished it yet, and the second joins it.
      const b = required(yield* second.poll())
      expect(b.input).toEqual(a.input)
      for (const [node, assignment, drift] of [
        [first, a, 0],
        [second, b, 0.05]
      ] as const) {
        const seed = assignment.input.task === "image" ? (assignment.input.seed ?? 0) : 0
        const picture = makePicture(256, 256, seed, drift)
        yield* node.hand(assignment, imageOutputFor(assignment.input, picture), picture)
      }
      const { checks } = yield* anyone.checks({ query: {} })
      expect(checks.map((check) => [check.outcome, check.detail])).toEqual([
        ["passed", expect.stringMatching(/differ from the reference, within/)],
        ["passed", expect.stringMatching(/differ from the reference, within/)]
      ])
    })
  ))

test("a node whose image canary waits for an answer gets no new one until it is settled", () =>
  run(
    Effect.gen(function* () {
      const first = yield* imageNode("active")
      const second = yield* imageNode("active")
      yield* makeDue(first)
      const a = required(yield* first.poll())
      const seed = a.input.task === "image" ? (a.input.seed ?? 0) : 0
      const picture = makePicture(256, 256, seed)
      yield* first.hand(a, imageOutputFor(a.input, picture), picture)

      yield* makeDue(first)
      expect(yield* first.poll()).toBeNull()

      // Another node settles it, and then the first gets a new one.
      yield* makeDue(second)
      const b = required(yield* second.poll())
      expect(b.input).toEqual(a.input)
      yield* second.hand(b, imageOutputFor(b.input, picture), picture)
      yield* makeDue(first)
      const next = required(yield* first.poll())
      expect(next.input).not.toEqual(a.input)
    })
  ))

test("an image that cannot be decoded is refused, whatever its header says", () =>
  run(
    Effect.gen(function* () {
      const node = yield* imageNode()
      const canary = required(yield* node.poll())
      // A real PNG header in front of garbage.
      const png = makePng(256, 256)
      const broken = new Uint8Array(png.length)
      broken.set(png.subarray(0, 33))
      broken.fill(7, 33)
      const error = yield* node.hand(canary, imageOutputFor(canary.input, broken), broken).pipe(Effect.flip)
      expect(error._tag).toBe("InvalidOutput")
    })
  ))

const searchNode = () =>
  makeNode({ tasks: ["search"], models: [{ task: "search", name: "duckduckgo" }] }, { standing: "new" })

const searchOutput = (urls: ReadonlyArray<string>): SearchOutput => ({
  task: "search",
  engine: "duckduckgo",
  results: urls.map((url, index) => ({ title: `Result ${index + 1}`, url, snippet: "" })),
  ms: 200
})

test("a search canary must find the site it knows, and an empty answer proves nothing", () =>
  run(
    Effect.gen(function* () {
      const anyone = yield* clientFor("")
      const hostFor = (assignment: Assignment) =>
        canarySearches.find((canary) => assignment.input.task === "search" && canary.query === assignment.input.query)
          ?.host

      const honest = yield* searchNode()
      const a = required(yield* honest.poll())
      expect(a.input).toMatchObject({ task: "search", engine: "duckduckgo", limit: 10 })
      yield* honest.hand(a, searchOutput(["https://example.com/a", `https://www.${hostFor(a)}/about`]))
      expect((yield* anyone.node({ params: { id: honest.nodeId } })).standing).toBe("active")

      const cheat = yield* searchNode()
      yield* cheat.hand(required(yield* cheat.poll()), searchOutput(["https://example.com/a", "https://example.com/b"]))
      expect((yield* anyone.node({ params: { id: cheat.nodeId } })).standing).toBe("quarantined")

      const empty = yield* searchNode()
      yield* empty.hand(required(yield* empty.poll()), searchOutput([]))
      expect(yield* anyone.node({ params: { id: empty.nodeId } })).toMatchObject({
        standing: "probation",
        strikes: 0,
        disputed: 1,
        balance: 18
      })
      // It is not stuck: it gets another canary.
      expect(yield* empty.poll()).not.toBeNull()
    })
  ))

test("the network lists where each node stands", () =>
  run(
    Effect.gen(function* () {
      const anyone = yield* clientFor("")
      const fresh = yield* makeNode({ tasks: ["echo"] }, { standing: "new" })
      yield* fresh.poll()
      const working = yield* makeNode()
      yield* working.poll()
      const standings = Object.fromEntries((yield* anyone.network()).nodes.map((node) => [node.nodeId, node.standing]))
      expect(standings).toEqual({ [fresh.nodeId]: "probation", [working.nodeId]: "active" })
      const unseen = yield* makeNode({ tasks: ["echo"] }, { standing: "new" })
      expect((yield* anyone.node({ params: { id: unseen.nodeId } }).pipe(Effect.flip))._tag).toBe("NodeNotFound")
    })
  ))
