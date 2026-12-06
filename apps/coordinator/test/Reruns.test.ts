import { afterAll, beforeEach, expect, test } from "bun:test"
import type { Assignment, JobId } from "@impossible-mesh/protocol"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { JobQueue } from "../src/JobQueue.ts"
import { Ledger } from "../src/Ledger.ts"
import { TREASURY_ACCOUNT_ID } from "../src/Migrations.ts"
import { Verification } from "../src/Verification.ts"
import { clientFor, imageOutputFor, makeHarness, makeNode, makePicture, reset, signUp } from "./support.ts"

// Every client job is run again on another node.
const { run, dispose } = makeHarness({ rerunPercent: 100 })
beforeEach(() => run(reset))
afterAll(dispose)

const echo = (text: string) => ({ task: "echo", text }) as const

const required = <A>(value: A | null | undefined): A => {
  expect(value).toBeDefined()
  expect(value).not.toBeNull()
  return value as A
}

const entriesOf = Effect.fnUntraced(function* (jobId: JobId) {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql<{ kind: string; amount: string }>`
    SELECT kind, amount::text AS amount FROM ledger_entries WHERE job_id = ${jobId} ORDER BY id
  `
  return rows.map((row) => [row.kind, Number(row.amount)] as const)
})

const rerunsOf = Effect.fnUntraced(function* (jobId: JobId) {
  const sql = yield* SqlClient.SqlClient
  return yield* sql<{ id: JobId; status: string; excluded_nodes: unknown; allowed_nodes: unknown; input: unknown }>`
    SELECT id, status, excluded_nodes, allowed_nodes, input FROM jobs WHERE rerun_of = ${jobId} ORDER BY created_at
  `
})

type Node = Effect.Success<ReturnType<typeof makeNode>>

// Hand in an echo result with the given text, right or wrong.
const answer = (node: Node, assignment: Assignment, text: string) => node.hand(assignment, { task: "echo", text })

test("a re-run on another node that agrees passes the job, and the network pays for it", () =>
  run(
    Effect.gen(function* () {
      const ledger = yield* Ledger
      const anyone = yield* clientFor("")
      const { client } = yield* signUp
      const first = yield* makeNode()
      const second = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("hello") } })

      yield* first.finish(required(yield* first.poll()))
      expect((yield* client.jobs.get({ params: { id: job.id } })).verification).toBe("pending")
      // The node that ran the job never gets to check itself.
      expect(yield* first.poll()).toBeNull()

      const rerun = required(yield* second.poll())
      expect(rerun.jobId).not.toBe(job.id)
      expect(rerun.input).toEqual(echo("hello"))
      yield* second.finish(rerun)

      const done = yield* client.jobs.get({ params: { id: job.id } })
      expect(done).toMatchObject({ verification: "passed", refunded: false })
      const { checks } = yield* anyone.checks({ query: {} })
      expect(checks.map((check) => [check.nodeId, check.kind, check.outcome])).toEqual([
        [second.nodeId, "rerun", "passed"],
        [first.nodeId, "rerun", "passed"]
      ])
      // The client paid for one job. The treasury paid for the re-run and
      // kept the fee on both.
      expect(yield* client.accounts.balance()).toMatchObject({ balance: 90, held: 0 })
      expect(yield* ledger.balance(TREASURY_ACCOUNT_ID)).toBe(-8)
    })
  ))

test("when the re-run disagrees a third node breaks the tie, and the odd one out is slashed", () =>
  run(
    Effect.gen(function* () {
      const anyone = yield* clientFor("")
      const { client } = yield* signUp
      const first = yield* makeNode()
      const liar = yield* makeNode()
      const third = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("hello") } })

      yield* first.finish(required(yield* first.poll()))
      yield* answer(liar, required(yield* liar.poll()), "goodbye")
      expect((yield* client.jobs.get({ params: { id: job.id } })).verification).toBe("pending")

      // Neither node that ran the job gets the tie-break.
      expect(yield* first.poll()).toBeNull()
      expect(yield* liar.poll()).toBeNull()
      const tiebreak = required(yield* third.poll())
      yield* third.finish(tiebreak)

      expect((yield* client.jobs.get({ params: { id: job.id } })).verification).toBe("passed")
      expect(yield* anyone.node({ params: { id: liar.nodeId } })).toMatchObject({
        standing: "quarantined",
        strikes: 1,
        balance: -91
      })
      expect(yield* anyone.node({ params: { id: first.nodeId } })).toMatchObject({ standing: "active", passed: 1 })
      const reruns = yield* rerunsOf(job.id)
      expect(reruns).toHaveLength(2)
      expect(reruns[1]?.excluded_nodes).toEqual([first.nodeId, liar.nodeId])
    })
  ))

test("a job whose own result was wrong is refunded and its node slashed", () =>
  run(
    Effect.gen(function* () {
      const anyone = yield* clientFor("")
      const { client } = yield* signUp
      const liar = yield* makeNode()
      const second = yield* makeNode()
      const third = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("hello") } })

      yield* answer(liar, required(yield* liar.poll()), "goodbye")
      expect((yield* client.jobs.get({ params: { id: job.id } })).output).toEqual(echo("goodbye"))
      yield* second.finish(required(yield* second.poll()))
      yield* third.finish(required(yield* third.poll()))

      const done = yield* client.jobs.get({ params: { id: job.id } })
      expect(done).toMatchObject({ status: "done", verification: "failed", refunded: true })
      expect(yield* client.accounts.balance()).toMatchObject({ balance: 100, held: 0 })
      expect(yield* entriesOf(job.id)).toEqual([
        ["hold", -10],
        ["earn", 9],
        ["fee", 1],
        ["slash", -100],
        ["refund", 10]
      ])
      expect((yield* anyone.node({ params: { id: liar.nodeId } })).standing).toBe("quarantined")
    })
  ))

test("when no two nodes agree the job is disputed and nobody is slashed", () =>
  run(
    Effect.gen(function* () {
      const anyone = yield* clientFor("")
      const { client } = yield* signUp
      const nodes = [yield* makeNode(), yield* makeNode(), yield* makeNode(), yield* makeNode()]
      const job = yield* client.jobs.submit({ payload: { input: echo("hello") } })

      for (const [index, node] of nodes.slice(0, 3).entries()) {
        yield* answer(node, required(yield* node.poll()), `answer ${index}`)
      }
      // After the original and two re-runs, the network stops asking.
      expect(yield* nodes[3]!.poll()).toBeNull()

      expect((yield* client.jobs.get({ params: { id: job.id } })).verification).toBe("disputed")
      const { checks } = yield* anyone.checks({ query: {} })
      expect(checks.map((check) => [check.outcome, check.slashed])).toEqual([
        ["disputed", 0],
        ["disputed", 0],
        ["disputed", 0]
      ])
      for (const node of nodes.slice(0, 3)) {
        expect(yield* anyone.node({ params: { id: node.nodeId } })).toMatchObject({ standing: "active", strikes: 0 })
      }
    })
  ))

test("a re-run nobody takes is tried again, and then the job is left unchecked", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const queue = yield* JobQueue
      const verification = yield* Verification
      const { client } = yield* signUp
      const only = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("hello") } })
      yield* only.finish(required(yield* only.poll()))

      const expireReruns = Effect.gen(function* () {
        yield* sql`UPDATE jobs SET expires_at = now() - interval '1 second' WHERE rerun_of = ${job.id} AND status = 'queued'`
        yield* queue.sweep
        yield* verification.sweep
      })
      yield* expireReruns
      expect((yield* rerunsOf(job.id)).map((rerun) => rerun.status)).toEqual(["failed", "queued"])
      expect((yield* client.jobs.get({ params: { id: job.id } })).verification).toBe("pending")
      yield* expireReruns
      expect((yield* rerunsOf(job.id)).map((rerun) => rerun.status)).toEqual(["failed", "failed"])
      expect((yield* client.jobs.get({ params: { id: job.id } })).verification).toBe("unchecked")
    })
  ))

test("a job that named its nodes is only re-run on those", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const mine = yield* makeNode()
      const alsoMine = yield* makeNode()
      const stranger = yield* makeNode()

      const alone = yield* client.jobs.submit({ payload: { input: echo("private"), nodes: [mine.nodeId] } })
      yield* mine.finish(required(yield* mine.poll()))
      expect((yield* client.jobs.get({ params: { id: alone.id } })).verification).toBe("unchecked")
      expect(yield* rerunsOf(alone.id)).toHaveLength(0)

      const shared = yield* client.jobs.submit({
        payload: { input: echo("private"), nodes: [mine.nodeId, alsoMine.nodeId] }
      })
      yield* mine.finish(required(yield* mine.poll()))
      expect(yield* stranger.poll()).toBeNull()
      yield* alsoMine.finish(required(yield* alsoMine.poll()))
      expect((yield* client.jobs.get({ params: { id: shared.id } })).verification).toBe("passed")
    })
  ))

test("an image re-run asks for the model and steps the first node used, and matches a near picture", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const caps = { tasks: ["image"], models: [{ task: "image", name: "flux2-klein-4b" }] } as const
      const first = yield* makeNode(caps)
      const second = yield* makeNode(caps)
      const job = yield* client.jobs.submit({
        payload: { input: { task: "image", prompt: "a lighthouse", width: 256, height: 256 } }
      })

      const original = required(yield* first.poll())
      const seed = original.input.task === "image" ? (original.input.seed ?? 0) : 0
      const picture = makePicture(256, 256, seed)
      yield* first.hand(original, imageOutputFor(original.input, picture), picture)

      const rerun = required(yield* second.poll())
      expect(rerun.input).toEqual({
        task: "image",
        prompt: "a lighthouse",
        width: 256,
        height: 256,
        seed,
        model: "flux2-klein-4b",
        steps: 4
      })
      const drifted = makePicture(256, 256, seed, 0.1)
      yield* second.hand(rerun, imageOutputFor(rerun.input, drifted), drifted)
      expect((yield* client.jobs.get({ params: { id: job.id } })).verification).toBe("passed")
    })
  ))

test("a result that names another model than the job pinned is refused", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const caps = { tasks: ["image"], models: [{ task: "image", name: "flux2-klein-4b" }] } as const
      const node = yield* makeNode(caps)
      yield* client.jobs.submit({
        payload: { input: { task: "image", prompt: "a lighthouse", width: 256, height: 256, steps: 4 } }
      })
      const assignment = required(yield* node.poll())
      const picture = makePicture(256, 256, 1)
      const output = { ...imageOutputFor(assignment.input, picture), steps: 8 }
      const error = yield* node.hand(assignment, output, picture).pipe(Effect.flip)
      expect(error._tag).toBe("InvalidOutput")
    })
  ))
