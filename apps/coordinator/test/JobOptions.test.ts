import { afterAll, beforeEach, expect, test } from "bun:test"
import type { JobId } from "@impossible-mesh/protocol"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { JobQueue } from "../src/JobQueue.ts"
import { clientFor, expireLease, makeHarness, makeNode, reset, signUp } from "./support.ts"

const { run, dispose } = makeHarness()
beforeEach(() => run(reset))
afterAll(dispose)

const echo = (text: string) => ({ task: "echo", text }) as const

// Move a job's expiry into the past.
const expire = Effect.fnUntraced(function* (id: JobId) {
  const sql = yield* SqlClient.SqlClient
  yield* sql`UPDATE jobs SET expires_at = now() - interval '1 second' WHERE id = ${id}`
})

test("a job nobody takes before its expiry fails as expired and is refunded", () =>
  run(
    Effect.gen(function* () {
      const queue = yield* JobQueue
      const { client } = yield* signUp
      const job = yield* client.jobs.submit({ payload: { input: echo("hurry"), expiresInSeconds: 900 } })
      expect(job.expiresAt).not.toBeNull()

      expect(yield* queue.sweep).toEqual({ requeued: 0, failed: 0, expired: 0, timedOut: 0 })
      yield* expire(job.id)

      // A node polling before the sweep runs does not get it either.
      const node = yield* makeNode()
      expect(yield* node.poll()).toBeNull()

      expect(yield* queue.sweep).toEqual({ requeued: 0, failed: 0, expired: 1, timedOut: 0 })
      const expired = yield* client.jobs.get({ params: { id: job.id } })
      expect(expired.status).toBe("failed")
      expect(expired.error?.code).toBe("expired")
      expect(expired.refunded).toBe(true)
      expect((yield* client.accounts.balance()).balance).toBe(100)
    })
  ))

test("expiry only applies while a job is queued", () =>
  run(
    Effect.gen(function* () {
      const queue = yield* JobQueue
      const { client } = yield* signUp
      const node = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("taken in time"), expiresInSeconds: 900 } })
      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")
      yield* expire(job.id)

      expect((yield* queue.sweep).expired).toBe(0)
      yield* node.finish(assignment)
      expect((yield* client.jobs.get({ params: { id: job.id } })).status).toBe("done")
    })
  ))

test("cancelling a queued job fails it and refunds it", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const job = yield* client.jobs.submit({ payload: { input: echo("never mind") } })
      const cancelled = yield* client.jobs.cancel({ params: { id: job.id } })
      expect(cancelled.status).toBe("failed")
      expect(cancelled.error?.code).toBe("cancelled")
      expect(cancelled.refunded).toBe(true)
      expect((yield* client.accounts.balance()).balance).toBe(100)

      const node = yield* makeNode()
      expect(yield* node.poll()).toBeNull()
    })
  ))

test("cancelling a running job takes the lease from its node", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("stop") } })
      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")

      yield* client.jobs.cancel({ params: { id: job.id } })
      const workers = (yield* clientFor("")).workers
      const heartbeat = yield* workers
        .heartbeat({ payload: { jobId: assignment.jobId, leaseToken: assignment.leaseToken } })
        .pipe(Effect.flip)
      expect(heartbeat._tag).toBe("LeaseLost")
      expect((yield* node.finish(assignment).pipe(Effect.flip))._tag).toBe("LeaseLost")
      expect((yield* client.accounts.balance()).balance).toBe(100)
    })
  ))

test("cancelling a finished job changes nothing", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("too late") } })
      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")
      yield* node.finish(assignment)

      const after = yield* client.jobs.cancel({ params: { id: job.id } })
      expect(after.status).toBe("done")
      expect(after.error).toBeNull()

      const missing = yield* client.jobs.cancel({ params: { id: crypto.randomUUID() as JobId } }).pipe(Effect.flip)
      expect(missing._tag).toBe("JobNotFound")
    })
  ))

test("a job for chosen nodes only goes to those nodes", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const trusted = yield* makeNode()
      const stranger = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("secret"), nodes: [trusted.nodeId] } })
      expect(job.nodes).toEqual([trusted.nodeId])

      expect(yield* stranger.poll()).toBeNull()
      expect((yield* trusted.poll())?.jobId).toBe(job.id)
    })
  ))

test("submitting again with the same client reference returns the first job", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const first = yield* client.jobs.submit({ payload: { input: echo("once"), clientRef: "darkroom-42" } })
      const again = yield* client.jobs.submit({ payload: { input: echo("once"), clientRef: "darkroom-42" } })
      expect(again.id).toBe(first.id)
      expect(again.clientRef).toBe("darkroom-42")
      expect((yield* client.accounts.balance()).balance).toBe(90)

      // Another account's reference is its own.
      const other = yield* signUp
      const theirs = yield* other.client.jobs.submit({ payload: { input: echo("once"), clientRef: "darkroom-42" } })
      expect(theirs.id).not.toBe(first.id)
    })
  ))

test("a queued job says how many jobs of its kind are ahead of it", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const first = yield* client.jobs.submit({ payload: { input: echo("first") } })
      const second = yield* client.jobs.submit({ payload: { input: echo("second") } })
      expect(first.queuePosition).toBe(0)
      expect(second.queuePosition).toBe(1)

      const node = yield* makeNode()
      yield* node.poll()
      expect((yield* client.jobs.get({ params: { id: second.id } })).queuePosition).toBe(0)
    })
  ))

test("a job whose nodes all went quiet says so", () =>
  run(
    Effect.gen(function* () {
      const queue = yield* JobQueue
      const { client } = yield* signUp
      const node = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("abandoned") } })
      for (let attempt = 0; attempt < 2; attempt++) {
        yield* node.poll()
        yield* expireLease(job.id)
        yield* queue.sweep
      }
      const failed = yield* client.jobs.get({ params: { id: job.id } })
      expect(failed.status).toBe("failed")
      expect(failed.attempts).toBe(2)
      expect(failed.error?.code).toBe("attempts_exhausted")
    })
  ))

test("the network lists the nodes online and the jobs waiting", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const anonymous = yield* clientFor("")
      const { client } = yield* signUp

      const empty = yield* anonymous.network()
      expect(empty.nodes).toEqual([])
      expect(empty.queued).toEqual([
        { task: "echo", count: 0 },
        { task: "image", count: 0 },
        { task: "search", count: 0 },
        { task: "train", count: 0 }
      ])
      expect(empty.imageSizes).toHaveLength(2)

      const painter = yield* makeNode({
        tasks: ["image"],
        models: [{ task: "image", name: "test-model", sizes: [{ width: 256, height: 256 }] }],
        device: "Test Machine, 8 GB"
      })
      const echoer = yield* makeNode()
      const asleep = yield* makeNode()
      yield* painter.poll()
      yield* asleep.poll()
      yield* sql`UPDATE nodes SET last_seen_at = now() - interval '2 minutes' WHERE id = ${asleep.nodeId}`
      yield* client.jobs.submit({ payload: { input: echo("waiting") } })
      yield* client.jobs.submit({ payload: { input: echo("also waiting") } })
      yield* echoer.poll()

      const status = yield* anonymous.network()
      expect(status.nodes.map((node) => node.nodeId).sort()).toEqual([painter.nodeId, echoer.nodeId].sort())
      const listed = status.nodes.find((node) => node.nodeId === painter.nodeId)
      expect(listed?.tasks).toEqual(["image"])
      expect(listed?.models[0]?.name).toBe("test-model")
      expect(listed?.device).toBe("Test Machine, 8 GB")
      expect(listed?.busy).toBe(false)
      expect(status.nodes.find((node) => node.nodeId === echoer.nodeId)?.busy).toBe(true)
      expect(status.queued).toEqual([
        { task: "echo", count: 1 },
        { task: "image", count: 0 },
        { task: "search", count: 0 },
        { task: "train", count: 0 }
      ])
    })
  ))
