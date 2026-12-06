import { afterAll, beforeEach, expect, test } from "bun:test"
import { type Assignment, type ImageOutput, Signing } from "@impossible-mesh/protocol"
import { Effect } from "effect"
import { Digest } from "effect/crypto"
import { SqlClient } from "effect/sql"
import { JobQueue } from "../src/JobQueue.ts"
import { clientFor, makeHarness, makeNode, makePng, reset, signUp } from "./support.ts"

const { run, dispose } = makeHarness()
beforeEach(() => run(reset))
afterAll(dispose)

// The test settings accept 256x256 and 256x512 images.
const image = (prompt: string, extra: { readonly model?: string; readonly seed?: number } = {}) =>
  ({ task: "image", prompt, width: 256, height: 256, ...extra }) as const

const imageNode = (model = "test-model") =>
  makeNode({
    tasks: ["image"],
    models: [{ task: "image", name: model, sizes: [{ width: 256, height: 256 }] }],
    device: "Test Machine, 8 GB"
  })

// What a node would say about an image it made for the assignment.
const describe = Effect.fnUntraced(function* (assignment: Assignment, png: Uint8Array) {
  if (assignment.input.task !== "image") {
    return yield* Effect.die(new Error("not an image job"))
  }
  const digest = yield* Digest.Digest
  return {
    task: "image",
    image: {
      sha256: yield* digest.digestHex(Digest.sha256, png),
      mime: "image/png",
      width: 256,
      height: 256,
      bytes: png.length
    },
    model: "test-model",
    seed: assignment.input.seed ?? 0,
    steps: 4,
    ms: 1234
  } satisfies ImageOutput
})

// Hand in a signed result for the assignment, with the image's bytes.
const handIn = Effect.fnUntraced(function* (
  node: Effect.Success<ReturnType<typeof makeNode>>,
  assignment: Assignment,
  output: ImageOutput,
  png: Uint8Array
) {
  const client = yield* clientFor("")
  return yield* client.workers.result({
    payload: {
      jobId: assignment.jobId,
      leaseToken: assignment.leaseToken,
      output,
      signature: yield* node.signResult(assignment.jobId, output),
      image: png
    }
  })
})

test("an image job gets a seed before it is queued", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const job = yield* client.jobs.submit({ payload: { input: image("a lighthouse") } })
      expect(job.status).toBe("queued")
      expect(job.price).toBe(50)
      expect(job.queuePosition).toBe(0)
      if (job.input.task !== "image") return
      expect(job.input.seed).toBeNumber()

      // A seed the client chose is kept.
      const chosen = yield* client.jobs.submit({ payload: { input: image("a lighthouse", { seed: 7 }) } })
      expect(chosen.input).toEqual(image("a lighthouse", { seed: 7 }))
    })
  ))

test("a size the network does not make is refused with the sizes it does", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const error = yield* client.jobs
        .submit({ payload: { input: { task: "image", prompt: "wide", width: 512, height: 256 } } })
        .pipe(Effect.flip)
      expect(error._tag).toBe("UnsupportedImageSize")
      if (error._tag !== "UnsupportedImageSize") return
      expect(error.sizes).toEqual([
        { width: 256, height: 256 },
        { width: 256, height: 512 }
      ])
      expect((yield* client.accounts.balance()).balance).toBe(100)
    })
  ))

test("an image job goes from queued to done, and its image can be fetched", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* imageNode()
      const job = yield* client.jobs.submit({ payload: { input: image("a red fox in snow") } })

      const notYet = yield* client.jobs.image({ params: { id: job.id } }).pipe(Effect.flip)
      expect(notYet._tag).toBe("ImageNotFound")

      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")
      expect(assignment.input).toEqual(job.input)

      const leased = yield* client.jobs.get({ params: { id: job.id } })
      expect(leased.leasedBy).toBe(node.nodeId)
      expect(leased.leasedAt).not.toBeNull()
      expect(leased.queuePosition).toBeNull()

      const png = makePng(256, 256)
      const output = yield* describe(assignment, png)
      const { earned } = yield* handIn(node, assignment, output, png)
      expect(earned).toBe(45)

      const done = yield* client.jobs.get({ params: { id: job.id } })
      expect(done.status).toBe("done")
      expect(done.output).toEqual(output)
      expect(done.leasedBy).toBeNull()
      expect(done.receipt?.device).toBe("Test Machine, 8 GB")
      expect(done.receipt?.charged).toBe(50)
      if (!done.receipt) return
      // The signature covers the output, and through its hash the image.
      const message = Signing.resultMessage(done.id, done.receipt.outputHash)
      expect(yield* Signing.verify(done.receipt.nodeId, done.receipt.signature, message)).toBe(true)

      const bytes = yield* client.jobs.image({ params: { id: job.id } })
      expect(bytes).toEqual(png)
    })
  ))

test("only the account that submitted an image job can fetch its image", () =>
  run(
    Effect.gen(function* () {
      const owner = yield* signUp
      const other = yield* signUp
      const node = yield* imageNode()
      const job = yield* owner.client.jobs.submit({ payload: { input: image("mine") } })
      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")
      const png = makePng(256, 256)
      yield* handIn(node, assignment, yield* describe(assignment, png), png)

      const error = yield* other.client.jobs.image({ params: { id: job.id } }).pipe(Effect.flip)
      expect(error._tag).toBe("ImageNotFound")
    })
  ))

test("an image that is not the one the output describes fails the job and refunds it", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* imageNode()
      const job = yield* client.jobs.submit({ payload: { input: image("a swap") } })
      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")

      const output = yield* describe(assignment, makePng(256, 256))
      const error = yield* handIn(node, assignment, output, makePng(256, 256)).pipe(Effect.flip)
      expect(error._tag).toBe("InvalidOutput")

      const failed = yield* client.jobs.get({ params: { id: job.id } })
      expect(failed.status).toBe("failed")
      expect(failed.error?.code).toBe("invalid_output")
      expect(failed.error?.message).toContain("SHA-256")
      expect(failed.refunded).toBe(true)
      expect((yield* client.accounts.balance()).balance).toBe(100)
    })
  ))

test("a blank image is refused", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* imageNode()
      const job = yield* client.jobs.submit({ payload: { input: image("nothing at all") } })
      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")

      const png = makePng(256, 256, "flat")
      const error = yield* handIn(node, assignment, yield* describe(assignment, png), png).pipe(Effect.flip)
      expect(error._tag).toBe("InvalidOutput")
      expect((yield* client.jobs.get({ params: { id: job.id } })).error?.message).toBe("The image is blank")
    })
  ))

test("an image of the wrong size is refused", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* imageNode()
      const job = yield* client.jobs.submit({ payload: { input: image("too tall") } })
      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")

      const png = makePng(256, 512)
      const output = yield* describe(assignment, png)
      const honest = { ...output, image: { ...output.image, height: 512 } }
      const error = yield* handIn(node, assignment, honest, png).pipe(Effect.flip)
      expect(error._tag).toBe("InvalidOutput")
      expect((yield* client.jobs.get({ params: { id: job.id } })).error?.message).toContain("256x256 was asked for")
    })
  ))

test("an image job that names a model only goes to nodes that list it", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const other = yield* imageNode("other-model")
      const echoOnly = yield* makeNode()
      const right = yield* imageNode("test-model")
      yield* client.jobs.submit({ payload: { input: image("picky", { model: "test-model" }) } })

      expect(yield* echoOnly.poll()).toBeNull()
      expect(yield* other.poll()).toBeNull()
      expect(yield* right.poll()).not.toBeNull()
    })
  ))

test("a node can say the model failed, and the job fails at once", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* imageNode()
      const job = yield* client.jobs.submit({ payload: { input: image("cursed prompt") } })
      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")

      const workers = (yield* clientFor("")).workers
      yield* workers.fail({
        payload: { jobId: assignment.jobId, leaseToken: assignment.leaseToken, reason: "out of memory" }
      })

      const failed = yield* client.jobs.get({ params: { id: job.id } })
      expect(failed.status).toBe("failed")
      expect(failed.error).toEqual({ code: "model_error", message: "out of memory" })
      expect(failed.refunded).toBe(true)
      expect((yield* client.accounts.balance()).balance).toBe(100)

      // The lease is gone, so the node cannot fail or finish it again.
      const again = yield* workers
        .fail({ payload: { jobId: assignment.jobId, leaseToken: assignment.leaseToken, reason: "again" } })
        .pipe(Effect.flip)
      expect(again._tag).toBe("LeaseLost")
    })
  ))

test("images are deleted after they have been kept long enough", () =>
  run(
    Effect.gen(function* () {
      const queue = yield* JobQueue
      const sql = yield* SqlClient.SqlClient
      const { client } = yield* signUp
      const node = yield* imageNode()
      const job = yield* client.jobs.submit({ payload: { input: image("fleeting") } })
      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")
      const png = makePng(256, 256)
      yield* handIn(node, assignment, yield* describe(assignment, png), png)

      expect(yield* queue.purgeImages).toBe(0)
      yield* sql`UPDATE images SET stored_at = now() - interval '25 hours' WHERE job_id = ${job.id}`
      expect(yield* queue.purgeImages).toBe(1)

      const error = yield* client.jobs.image({ params: { id: job.id } }).pipe(Effect.flip)
      expect(error._tag).toBe("ImageNotFound")
      if (error._tag !== "ImageNotFound") return
      expect(error.message).toContain("deleted")
      // The job still says what the image was.
      expect((yield* client.jobs.get({ params: { id: job.id } })).output).toEqual(yield* describe(assignment, png))
    })
  ))
