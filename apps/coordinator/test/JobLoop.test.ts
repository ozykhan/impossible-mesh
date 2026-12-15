import { afterAll, beforeEach, expect, test } from "bun:test"
import { Signing } from "@impossible-mesh/protocol"
import { DateTime, Effect, Fiber } from "effect"
import { JobQueue } from "../src/JobQueue.ts"
import { clientFor, expireLease, makeNode, makeHarness, reset, signUp } from "./support.ts"

const { run, dispose } = makeHarness()
beforeEach(() => run(reset))
afterAll(dispose)

const echo = (text: string) => ({ task: "echo", text }) as const

test("the system API reports healthy", () =>
  run(
    Effect.gen(function* () {
      const client = yield* clientFor("")
      expect((yield* client.health()).status).toBe("ok")
    })
  ))

test("submitting a job needs a valid API key", () =>
  run(
    Effect.gen(function* () {
      const stranger = yield* clientFor("im_not-a-real-key")
      const error = yield* stranger.jobs.submit({ payload: { input: echo("hi") } }).pipe(Effect.flip)
      expect(error._tag).toBe("Unauthorized")
    })
  ))

test("a job goes from queued to done with a signed receipt", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* makeNode()

      const submitted = yield* client.jobs.submit({ payload: { input: echo("hello") } })
      expect(submitted.status).toBe("queued")
      expect(submitted.attempts).toBe(0)

      const assignment = yield* node.poll()
      expect(assignment?.jobId).toBe(submitted.id)
      expect(assignment?.input).toEqual(echo("hello"))
      if (!assignment) return
      expect((yield* client.jobs.get({ params: { id: submitted.id } })).status).toBe("leased")

      const { leaseExpiresAt } = yield* client.workers.heartbeat({
        payload: { jobId: assignment.jobId, leaseToken: assignment.leaseToken }
      })
      expect(DateTime.toEpochMillis(leaseExpiresAt)).toBeGreaterThanOrEqual(
        DateTime.toEpochMillis(assignment.leaseExpiresAt)
      )

      const output = echo("hello")
      yield* client.workers.result({
        payload: {
          jobId: assignment.jobId,
          leaseToken: assignment.leaseToken,
          output,
          signature: yield* node.signResult(assignment.jobId, output)
        }
      })

      const done = yield* client.jobs.get({ params: { id: submitted.id } })
      expect(done.status).toBe("done")
      expect(done.attempts).toBe(1)
      expect(done.output).toEqual(output)
      expect(done.receipt?.nodeId).toBe(node.nodeId)

      // Anyone can check the receipt against the node's public key.
      if (!done.receipt) return
      const message = Signing.resultMessage(done.id, done.receipt.outputHash)
      expect(yield* Signing.verify(done.receipt.nodeId, done.receipt.signature, message)).toBe(true)
      expect(done.receipt.outputHash).toBe(yield* Signing.hashOutput(output))
    })
  ))

test("a poll on an empty queue comes back empty", () =>
  run(
    Effect.gen(function* () {
      const node = yield* makeNode()
      expect(yield* node.poll()).toBeNull()
    })
  ))

test("a held poll picks up a job that is submitted later", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* makeNode()

      const waiting = yield* Effect.forkChild(node.poll(2))
      yield* Effect.sleep("100 millis")
      const submitted = yield* client.jobs.submit({ payload: { input: echo("late") } })

      const assignment = yield* Fiber.join(waiting)
      expect(assignment?.jobId).toBe(submitted.id)
    })
  ))

test("a job is leased to only one of two nodes polling at once", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const first = yield* makeNode()
      const second = yield* makeNode()
      yield* client.jobs.submit({ payload: { input: echo("only once") } })

      const assignments = yield* Effect.all([first.poll(), second.poll()], { concurrency: 2 })
      expect(assignments.filter((assignment) => assignment !== null)).toHaveLength(1)
    })
  ))

test("a node only gets the kinds of task it says it can run", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const idle = yield* makeNode({ tasks: [] })
      yield* client.jobs.submit({ payload: { input: echo("not for you") } })
      expect(yield* idle.poll()).toBeNull()
    })
  ))

test("a poll must be freshly signed by the node's own key", () =>
  run(
    Effect.gen(function* () {
      const client = yield* clientFor("")
      const node = yield* makeNode()
      const impostor = yield* makeNode()
      const poll = yield* node.signedPoll()

      // Someone else's signature on this node's id.
      const forged = { ...poll, signature: (yield* impostor.signedPoll()).signature }
      expect((yield* client.workers.poll({ payload: forged }).pipe(Effect.flip))._tag).toBe("InvalidSignature")

      // A correctly signed poll from ten minutes ago.
      const timestamp = poll.timestamp - 10 * 60 * 1000
      const stale = {
        ...poll,
        timestamp,
        signature: yield* Signing.sign(node.privateKey, Signing.pollMessage(timestamp))
      }
      expect((yield* client.workers.poll({ payload: stale }).pipe(Effect.flip))._tag).toBe("InvalidSignature")
    })
  ))

test("a result signed by another node is rejected and the lease stays", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* makeNode()
      const impostor = yield* makeNode()
      const submitted = yield* client.jobs.submit({ payload: { input: echo("mine") } })
      const assignment = yield* node.poll()
      if (!assignment) return expect(assignment).not.toBeNull()

      const output = echo("mine")
      const lease = { jobId: assignment.jobId, leaseToken: assignment.leaseToken }
      const forged = yield* client.workers
        .result({ payload: { ...lease, output, signature: yield* impostor.signResult(assignment.jobId, output) } })
        .pipe(Effect.flip)
      expect(forged._tag).toBe("InvalidSignature")

      // A signature over a different output does not pass either.
      const swapped = yield* client.workers
        .result({
          payload: { ...lease, output, signature: yield* node.signResult(assignment.jobId, echo("something else")) }
        })
        .pipe(Effect.flip)
      expect(swapped._tag).toBe("InvalidSignature")

      expect((yield* client.jobs.get({ params: { id: submitted.id } })).status).toBe("leased")
    })
  ))

test("an expired lease puts the job back in the queue for another node", () =>
  run(
    Effect.gen(function* () {
      const queue = yield* JobQueue
      const { client } = yield* signUp
      const quiet = yield* makeNode()
      const awake = yield* makeNode()
      const submitted = yield* client.jobs.submit({ payload: { input: echo("pass it on") } })

      const first = yield* quiet.poll()
      if (!first) return expect(first).not.toBeNull()

      // A lease that is still alive is left alone.
      expect(yield* queue.sweep).toEqual({ requeued: 0, failed: 0, expired: 0, timedOut: 0 })

      yield* expireLease(submitted.id)
      expect(yield* queue.sweep).toEqual({ requeued: 1, failed: 0, expired: 0, timedOut: 0 })
      expect((yield* client.jobs.get({ params: { id: submitted.id } })).status).toBe("queued")

      const second = yield* awake.poll()
      expect(second?.jobId).toBe(submitted.id)
      if (!second) return

      // The quiet node wakes up too late: its lease is gone.
      const output = echo("pass it on")
      const stale = { jobId: first.jobId, leaseToken: first.leaseToken }
      expect((yield* client.workers.heartbeat({ payload: stale }).pipe(Effect.flip))._tag).toBe("LeaseLost")
      const late = yield* client.workers
        .result({ payload: { ...stale, output, signature: yield* quiet.signResult(first.jobId, output) } })
        .pipe(Effect.flip)
      expect(late._tag).toBe("LeaseLost")

      yield* client.workers.result({
        payload: {
          jobId: second.jobId,
          leaseToken: second.leaseToken,
          output,
          signature: yield* awake.signResult(second.jobId, output)
        }
      })
      const done = yield* client.jobs.get({ params: { id: submitted.id } })
      expect(done.status).toBe("done")
      expect(done.attempts).toBe(2)
      expect(done.receipt?.nodeId).toBe(awake.nodeId)
    })
  ))

test("a job fails once it has used up its attempts", () =>
  run(
    Effect.gen(function* () {
      const queue = yield* JobQueue
      const { client } = yield* signUp
      const node = yield* makeNode()
      const submitted = yield* client.jobs.submit({ payload: { input: echo("doomed") } })

      // The test settings allow two attempts.
      expect(yield* node.poll()).not.toBeNull()
      yield* expireLease(submitted.id)
      expect(yield* queue.sweep).toEqual({ requeued: 1, failed: 0, expired: 0, timedOut: 0 })

      expect(yield* node.poll()).not.toBeNull()
      yield* expireLease(submitted.id)
      expect(yield* queue.sweep).toEqual({ requeued: 0, failed: 1, expired: 0, timedOut: 0 })

      const failed = yield* client.jobs.get({ params: { id: submitted.id } })
      expect(failed.status).toBe("failed")
      expect(failed.receipt).toBeNull()
      expect(yield* node.poll()).toBeNull()
    })
  ))

test("an account cannot read another account's job", () =>
  run(
    Effect.gen(function* () {
      const owner = yield* signUp
      const other = yield* signUp
      const submitted = yield* owner.client.jobs.submit({ payload: { input: echo("private") } })

      const error = yield* other.client.jobs.get({ params: { id: submitted.id } }).pipe(Effect.flip)
      expect(error._tag).toBe("JobNotFound")
    })
  ))
