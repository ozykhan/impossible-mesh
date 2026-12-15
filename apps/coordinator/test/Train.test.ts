import { afterAll, beforeEach, expect, test } from "bun:test"
import {
  type Assignment,
  type Capabilities,
  type JobId,
  type LeaseToken,
  LeaseTokenHeader,
  type MoodboardId,
  Safetensors,
  type TrainOutput
} from "@impossible-mesh/protocol"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { JobQueue } from "../src/JobQueue.ts"
import { roundSteps, Training, verdictOf } from "../src/Training.ts"
import { clientFor, expireLease, imageOutputFor, makeHarness, makeNode, makePicture, reset, signUp } from "./support.ts"

const { dispose, run } = makeHarness()
afterAll(dispose)
beforeEach(() => run(reset))

// Give an account enough credits to train.
const grant = Effect.fnUntraced(function* (accountId: string) {
  const sql = yield* SqlClient.SqlClient
  yield* sql`
    INSERT INTO ledger_entries (account_id, kind, amount, created_at) VALUES (${accountId}, 'grant', 10000, now())
  `
})

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

// The Mac mini that trains: it lists train, can render with a LoRA and has
// the memory free.
const trainer: Capabilities = {
  tasks: ["train", "image"],
  models: [{ task: "image", name: "flux2-klein-4b", sizes: [{ width: 256, height: 256 }], lora: true }],
  memoryGb: 24,
  freeMemoryGb: 20
}

// The MacBook: images only, no LoRA.
const renderer: Capabilities = {
  tasks: ["image"],
  models: [{ task: "image", name: "flux2-klein-4b", sizes: [{ width: 256, height: 256 }] }],
  memoryGb: 16,
  freeMemoryGb: 9
}

type Client = Effect.Success<ReturnType<typeof clientFor>>

// A moodboard of `count` different pictures, captioned by number.
const makeBoard = Effect.fnUntraced(function* (client: Client, count: number, firstSeed = 1) {
  const board = yield* client.moodboards.create({ payload: { rights: "own", name: "test board" } })
  for (let n = 0; n < count; n++) {
    yield* client.moodboards.addImage({
      params: { id: board.id },
      payload: { image: makePicture(64, 64, firstSeed + n), caption: `picture ${n}` }
    })
  }
  return board.id
})

// A LoRA as mflux saves one: A and B matrices for two layers. A fresh one has
// every B at zero.
const makeLora = (trained: boolean, rank = 4) => {
  const values = (length: number, fill: boolean) =>
    Float32Array.from({ length }, (_, i) => (fill ? Math.sin(i + 1) / 10 : 0))
  return Safetensors.write([
    { name: "transformer.blocks.0.attn.to_q.lora_A.weight", shape: [rank, 8], values: values(rank * 8, true) },
    { name: "transformer.blocks.0.attn.to_q.lora_B.weight", shape: [8, rank], values: values(8 * rank, trained) },
    { name: "transformer.blocks.0.attn.to_k.lora_A.weight", shape: [rank, 8], values: values(rank * 8, true) },
    { name: "transformer.blocks.0.attn.to_k.lora_B.weight", shape: [8, rank], values: values(8 * rank, trained) }
  ])
}

const prompts = ["a lighthouse", "a bowl of fruit", "an old fisherman", "a street at night"]

// Eight test renders: each prompt without and with the LoRA.
const makeRenders = (firstSeed = 500) =>
  prompts.flatMap((prompt, i) => [
    { prompt, lora: false, bytes: makePicture(64, 64, firstSeed + i * 2) },
    { prompt, lora: true, bytes: makePicture(64, 64, firstSeed + i * 2 + 1) }
  ])

const trainOutputFor = (
  assignment: Assignment,
  lora: Uint8Array,
  renders: ReadonlyArray<{ readonly prompt: string; readonly lora: boolean; readonly bytes: Uint8Array }>,
  score: TrainOutput["score"] = {
    model: "openai/clip-vit-base-patch32",
    styleWith: 0.8,
    styleWithout: 0.7,
    promptWith: 0.3,
    promptWithout: 0.31
  }
): TrainOutput => {
  if (assignment.input.task !== "train") {
    throw new Error("not a train job")
  }
  return {
    task: "train",
    lora: { sha256: sha256(lora), bytes: lora.length, rank: 4 },
    baseModel: "flux2-klein-base-4b",
    renderModel: "flux2-klein-4b",
    trigger: assignment.input.trigger ?? "",
    steps: assignment.input.steps ?? 0,
    seed: assignment.input.seed ?? 0,
    resolution: 512,
    renders: renders.map((render, i) => ({
      prompt: render.prompt,
      lora: render.lora,
      seed: i,
      sha256: sha256(render.bytes),
      mime: "image/png",
      width: 64,
      height: 64,
      bytes: render.bytes.length
    })),
    score,
    trainMs: 1000,
    scoreMs: 100
  }
}

// Upload the LoRA the way a worker does when the coordinator has no bucket:
// ask where, then PUT each slice with the lease token.
const upload = Effect.fnUntraced(function* (assignment: Assignment, lora: Uint8Array) {
  const workers = (yield* clientFor("")).workers
  const link = yield* workers.uploadLink({
    payload: { jobId: assignment.jobId, leaseToken: assignment.leaseToken, sha256: sha256(lora), bytes: lora.length }
  })
  for (const [part, slice] of link.parts.entries()) {
    expect(slice.url).toBe(`/workers/uploads/${assignment.jobId}/${part}`)
    yield* workers.uploadPart({
      params: { jobId: assignment.jobId, part },
      headers: { [LeaseTokenHeader]: assignment.leaseToken },
      payload: lora.subarray(slice.offset, slice.offset + slice.length)
    })
  }
})

// Train a LoRA from start to end and return its id.
const trainLora = Effect.fnUntraced(function* (client: Client, firstSeed = 1) {
  const moodboard = yield* makeBoard(client, 20, firstSeed)
  const job = yield* client.jobs.submit({ payload: { input: { task: "train", moodboard, steps: 200 } } })
  const node = yield* makeNode(trainer)
  const assignment = (yield* node.poll())!
  const lora = makeLora(true)
  yield* upload(assignment, lora)
  const renders = makeRenders()
  yield* node.hand(
    assignment,
    trainOutputFor(assignment, lora, renders),
    undefined,
    renders.map((render) => render.bytes)
  )
  return { id: job.id, node, lora }
})

test("steps are rounded to whole passes over the training images", () => {
  expect(roundSteps(500, 16)).toBe(496)
  expect(roundSteps(500, 36)).toBe(504)
  expect(roundSteps(200, 36)).toBe(216)
  expect(roundSteps(1500, 36)).toBe(1476)
  expect(roundSteps(200, 16)).toBe(208)
})

test("a moodboard keeps scaled-down copies of its images, and refuses repeats and a 41st", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const board = yield* client.moodboards.create({ payload: { rights: "own" } })
      expect(board.status).toBe("open")

      // A large image is scaled down to 1024 on its longest side.
      const big = yield* client.moodboards.addImage({
        params: { id: board.id },
        payload: { image: makePicture(1600, 800, 1), caption: "  a wide one  " }
      })
      expect(big).toMatchObject({ index: 0, width: 1024, height: 512, caption: "a wide one" })

      const again = yield* client.moodboards
        .addImage({ params: { id: board.id }, payload: { image: makePicture(1600, 800, 1) } })
        .pipe(Effect.flip)
      expect(again._tag).toBe("MoodboardRefused")

      const junk = yield* client.moodboards
        .addImage({ params: { id: board.id }, payload: { image: new TextEncoder().encode("not an image") } })
        .pipe(Effect.flip)
      expect(junk._tag).toBe("MoodboardRefused")

      for (let n = 1; n < 40; n++) {
        yield* client.moodboards.addImage({
          params: { id: board.id },
          payload: { image: makePicture(32, 32, 100 + n) }
        })
      }
      const full = yield* client.moodboards
        .addImage({ params: { id: board.id }, payload: { image: makePicture(32, 32, 999) } })
        .pipe(Effect.flip)
      expect(full._tag).toBe("MoodboardRefused")

      const read = yield* client.moodboards.get({ params: { id: board.id } })
      expect(read.images).toHaveLength(40)
      expect(read.rights).toBe("own")

      // Another account cannot see it.
      const other = (yield* signUp).client
      const hidden = yield* other.moodboards.get({ params: { id: board.id } }).pipe(Effect.flip)
      expect(hidden._tag).toBe("MoodboardNotFound")
    })
  ))

test("a train job needs 20 images, costs 15 credits a step and claims its moodboard", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { account, client } = yield* signUp
      yield* grant(account.accountId)

      const small = yield* makeBoard(client, 19)
      const refused = yield* client.jobs
        .submit({ payload: { input: { task: "train", moodboard: small } } })
        .pipe(Effect.flip)
      expect(refused._tag).toBe("JobRefused")

      const moodboard = yield* makeBoard(client, 20, 100)
      const job = yield* client.jobs.submit({ payload: { input: { task: "train", moodboard, steps: 500 } } })
      if (job.input.task !== "train") throw new Error("not a train job")
      // 16 images are trained on and 4 held out: 31 passes of 16.
      expect(job.input.steps).toBe(496)
      expect(job.input.trigger).toMatch(/^msh[a-z]{6}$/)
      expect(job.input.seed).toBeNumber()
      expect(job.price).toBe(496 * 15)
      expect((yield* client.accounts.balance()).balance).toBe(10_100 - 496 * 15)

      expect((yield* client.moodboards.get({ params: { id: moodboard } })).status).toBe("training")
      const twice = yield* client.jobs.submit({ payload: { input: { task: "train", moodboard } } }).pipe(Effect.flip)
      expect(twice._tag).toBe("JobRefused")

      // The price of 200 steps is more than a fresh account has.
      const poor = (yield* signUp).client
      const board = yield* makeBoard(poor, 20, 300)
      const broke = yield* poor.jobs
        .submit({ payload: { input: { task: "train", moodboard: board } } })
        .pipe(Effect.flip)
      expect(broke._tag).toBe("InsufficientCredits")
    })
  ))

test("only a node that offers training, with memory free, gets a train job, with its images and captions", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { account, client } = yield* signUp
      yield* grant(account.accountId)
      const moodboard = yield* makeBoard(client, 22)
      const job = yield* client.jobs.submit({ payload: { input: { task: "train", moodboard, steps: 200 } } })
      if (job.input.task !== "train") throw new Error("not a train job")

      expect(yield* (yield* makeNode(renderer)).poll()).toBeNull()
      const busy = yield* makeNode({ ...trainer, freeMemoryGb: 6 })
      expect(yield* busy.poll()).toBeNull()

      const node = yield* makeNode(trainer)
      const assignment = (yield* node.poll())!
      expect(assignment.jobId).toBe(job.id)
      expect(assignment.heartbeatIntervalMs).toBe(20_000)
      const leaseMs = assignment.leaseExpiresAt.epochMilliseconds - Date.now()
      expect(leaseMs).toBeGreaterThan(110_000)
      expect(leaseMs).toBeLessThanOrEqual(120_000)

      const files = assignment.files ?? []
      expect(files.filter((file) => file.role === "train")).toHaveLength(18)
      expect(files.filter((file) => file.role === "heldout")).toHaveLength(4)
      const first = files.find((file) => file.role === "train")!
      expect(first.caption).toMatch(new RegExp(`^picture \\d+, in the style of ${job.input.trigger}$`))
      expect(files.find((file) => file.role === "heldout")!.caption).toBeUndefined()

      // Without a bucket the node fetches each file from the coordinator,
      // with its lease token.
      const workers = (yield* clientFor("")).workers
      const bytes = yield* workers.file({
        params: { jobId: assignment.jobId, name: first.name },
        headers: { [LeaseTokenHeader]: assignment.leaseToken }
      })
      expect(first.url).toBe(`/workers/files/${assignment.jobId}/${first.name}`)
      expect(sha256(bytes)).toBe(first.sha256)
      expect(bytes.length).toBe(first.bytes)

      const stranger = yield* workers
        .file({
          params: { jobId: assignment.jobId, name: first.name },
          headers: { [LeaseTokenHeader]: "x".repeat(43) as LeaseToken }
        })
        .pipe(Effect.flip)
      expect(stranger._tag).toBe("LeaseLost")
      const elsewhere = yield* workers
        .file({
          params: { jobId: assignment.jobId, name: "../secrets" },
          headers: { [LeaseTokenHeader]: assignment.leaseToken }
        })
        .pipe(Effect.flip)
      expect(elsewhere._tag).toBe("FileNotFound")
    })
  ))

test("heartbeats carry progress, and a LoRA that passes its checks is delivered, paid and saved", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { account, client } = yield* signUp
      yield* grant(account.accountId)
      const moodboard = yield* makeBoard(client, 20)
      const job = yield* client.jobs.submit({ payload: { input: { task: "train", moodboard, steps: 200 } } })
      const node = yield* makeNode(trainer)
      const assignment = (yield* node.poll())!
      const workers = (yield* clientFor("")).workers

      yield* workers.heartbeat({
        payload: {
          jobId: assignment.jobId,
          leaseToken: assignment.leaseToken,
          progress: { step: 50, of: 208, secondsPerStep: 8 }
        }
      })
      const running = yield* client.jobs.get({ params: { id: job.id } })
      expect(running.progress).toMatchObject({ step: 50, of: 208, etaSeconds: 1264 })

      // A big LoRA goes up in slices.
      const lora = makeLora(true, 4)
      yield* upload(assignment, lora)
      const renders = makeRenders()
      const { earned } = yield* node.hand(
        assignment,
        trainOutputFor(assignment, lora, renders),
        undefined,
        renders.map((render) => render.bytes)
      )
      expect(earned).toBe(208 * 15 - Math.floor((208 * 15) / 10))

      const done = yield* client.jobs.get({ params: { id: job.id } })
      expect(done.status).toBe("done")
      expect(done.receipt?.charged).toBe(208 * 15)

      const lora_ = yield* client.loras.get({ params: { id: job.id } })
      expect(lora_).toMatchObject({
        id: job.id,
        moodboard,
        sha256: sha256(lora),
        rank: 4,
        steps: 208,
        images: 16,
        rights: "own",
        verdict: "passed"
      })
      expect(lora_.renders).toHaveLength(8)
      expect(lora_.nearestBoardBits).toBeGreaterThan(10)
      expect((yield* client.loras.list()).loras.map((item) => item.id)).toEqual([job.id])

      // The file and the renders can be fetched back.
      expect(sha256(yield* client.loras.file({ params: { id: job.id } }))).toBe(sha256(lora))
      expect(sha256(yield* client.loras.render({ params: { id: job.id, n: 1 } }))).toBe(sha256(renders[1]!.bytes))

      // The moodboard's images are deleted once the LoRA is delivered.
      const training = yield* Training
      yield* training.purge
      const board = yield* client.moodboards.get({ params: { id: moodboard } })
      expect(board.status).toBe("trained")
      const left = yield* sql<{ count: number }>`SELECT count(*)::int AS count FROM files WHERE key LIKE 'moodboards/%'`
      expect(left[0]?.count).toBe(0)
      const parts = yield* sql<{ count: number }>`SELECT count(*)::int AS count FROM files WHERE key LIKE 'uploads/%'`
      expect(parts[0]?.count).toBe(0)
    })
  ))

test("a LoRA that was never trained, or not uploaded, fails the job and refunds it", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { account, client } = yield* signUp
      yield* grant(account.accountId)
      const node = yield* makeNode(trainer)
      const renders = makeRenders()

      const untrained = makeLora(false)
      const first = yield* client.jobs.submit({
        payload: { input: { task: "train", moodboard: yield* makeBoard(client, 20), steps: 200 } }
      })
      const assignment = (yield* node.poll())!
      yield* upload(assignment, untrained)
      const refused = yield* node
        .hand(
          assignment,
          trainOutputFor(assignment, untrained, renders),
          undefined,
          renders.map((render) => render.bytes)
        )
        .pipe(Effect.flip)
      expect(refused._tag).toBe("InvalidOutput")
      expect(refused.message).toContain("never trained")
      const failed = yield* client.jobs.get({ params: { id: first.id } })
      expect(failed).toMatchObject({ status: "failed", refunded: true, error: { code: "invalid_output" } })

      // A failed job lets the moodboard be trained on again.
      const moodboard = failed.input.task === "train" ? failed.input.moodboard : ("" as MoodboardId)
      yield* client.jobs.submit({ payload: { input: { task: "train", moodboard, steps: 200 } } })
      const second = (yield* node.poll())!
      const missing = yield* node
        .hand(
          second,
          trainOutputFor(second, makeLora(true), renders),
          undefined,
          renders.map((render) => render.bytes)
        )
        .pipe(Effect.flip)
      expect(missing._tag).toBe("InvalidOutput")
      expect(missing.message).toBe("The LoRA file was not uploaded")
      expect((yield* client.accounts.balance()).balance).toBe(10_100)
    })
  ))

test("a render with the LoRA that copies a moodboard image scores low, but is still paid", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { account, client } = yield* signUp
      yield* grant(account.accountId)
      const job = yield* client.jobs.submit({
        payload: { input: { task: "train", moodboard: yield* makeBoard(client, 20, 1), steps: 200 } }
      })
      const node = yield* makeNode(trainer)
      const assignment = (yield* node.poll())!
      const lora = makeLora(true)
      yield* upload(assignment, lora)
      // The first render with the LoRA is moodboard image 3 itself.
      const renders = makeRenders().map((render, i) =>
        i === 1 ? { ...render, bytes: makePicture(64, 64, 4) } : render
      )
      yield* node.hand(
        assignment,
        trainOutputFor(assignment, lora, renders),
        undefined,
        renders.map((render) => render.bytes)
      )
      const saved = yield* client.loras.get({ params: { id: job.id } })
      expect(saved.nearestBoardBits).toBe(0)
      expect(saved.verdict).toBe("low")
      expect(saved.verdictDetail).toContain("near copy")
    })
  ))

test("the verdict reads the score", () => {
  const settings = { copyBits: 10, minStyleGain: 0.01, maxPromptLoss: 0.03 }
  const score = { model: "clip", styleWith: 0.8, styleWithout: 0.7, promptWith: 0.3, promptWithout: 0.31 }
  expect(verdictOf(score, 30, settings).verdict).toBe("passed")
  expect(verdictOf({ ...score, styleWith: 0.705 }, 30, settings).detail).toContain("barely moves the style")
  expect(verdictOf({ ...score, promptWith: 0.2 }, 30, settings).detail).toContain("drowns the prompts")
  expect(verdictOf(null, 30, settings).verdict).toBe("unscored")
})

test("a train job that loses its lease goes back to its node without using an attempt, and times out at last", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const queue = yield* JobQueue
      const { account, client } = yield* signUp
      yield* grant(account.accountId)
      const job = yield* client.jobs.submit({
        payload: { input: { task: "train", moodboard: yield* makeBoard(client, 20), steps: 200 } }
      })
      const node = yield* makeNode(trainer)
      const first = (yield* node.poll())!
      yield* (yield* clientFor("")).workers.heartbeat({
        payload: { jobId: first.jobId, leaseToken: first.leaseToken, progress: { step: 100, of: 208 } }
      })

      // The Mac restarted: the lease runs out and the job waits for it.
      for (let round = 0; round < 3; round++) {
        yield* expireLease(job.id as JobId)
        expect(yield* queue.sweep).toMatchObject({ requeued: 1, failed: 0 })
        const waiting = yield* client.jobs.get({ params: { id: job.id } })
        expect(waiting.status).toBe("queued")
        expect(waiting.progress?.step).toBe(100)
        expect((yield* node.poll())!.jobId).toBe(job.id)
      }
      expect((yield* client.jobs.get({ params: { id: job.id } })).attempts).toBe(1)

      // Far past three times what 208 steps should take, it gives up.
      yield* sql`UPDATE jobs SET first_leased_at = now() - interval '2 hours' WHERE id = ${job.id}`
      expect((yield* queue.sweep).timedOut).toBe(1)
      const timedOut = yield* client.jobs.get({ params: { id: job.id } })
      expect(timedOut).toMatchObject({ status: "failed", refunded: true, error: { code: "timed_out" } })
    })
  ))

test("an image in the style of a LoRA costs more, goes only to a node that can load it, and stays private", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { account, client } = yield* signUp
      yield* grant(account.accountId)
      const { id, lora } = yield* trainLora(client)
      const saved = yield* client.loras.get({ params: { id } })

      const job = yield* client.jobs.submit({
        payload: { input: { task: "image", prompt: "a harbour", width: 256, height: 256, lora: { id } } }
      })
      expect(job.price).toBe(80)
      if (job.input.task !== "image") throw new Error("not an image job")
      expect(job.input.lora).toEqual({ id, scale: 0.75, trigger: saved.trigger })

      // The MacBook cannot load a LoRA, so it does not get the job.
      expect(yield* (yield* makeNode(renderer)).poll()).toBeNull()
      const node = yield* makeNode(trainer)
      const assignment = (yield* node.poll())!
      expect(assignment.files).toEqual([
        {
          name: `${id}.safetensors`,
          role: "lora",
          sha256: sha256(lora),
          bytes: lora.length,
          url: `/workers/files/${assignment.jobId}/${id}.safetensors`
        }
      ])
      const fetched = yield* (yield* clientFor("")).workers.file({
        params: { jobId: assignment.jobId, name: `${id}.safetensors` },
        headers: { [LeaseTokenHeader]: assignment.leaseToken }
      })
      expect(sha256(fetched)).toBe(sha256(lora))

      // The output must say it used this LoRA, at this scale.
      const picture = makePicture(256, 256, 77)
      const plain = imageOutputFor(assignment.input, picture)
      const without = yield* node.hand(assignment, plain, picture).pipe(Effect.flip)
      expect(without._tag).toBe("InvalidOutput")

      const again = yield* client.jobs.submit({
        payload: { input: { task: "image", prompt: "a harbour", width: 256, height: 256, lora: { id, scale: 1 } } }
      })
      const second = (yield* node.poll())!
      yield* node.hand(
        second,
        { ...imageOutputFor(second.input, picture), lora: { sha256: sha256(lora), scale: 1 } },
        picture
      )
      expect((yield* client.jobs.get({ params: { id: again.id } })).status).toBe("done")

      // Nobody else can use it or see it.
      const other = (yield* signUp).client
      const stolen = yield* other.jobs
        .submit({ payload: { input: { task: "image", prompt: "x", width: 256, height: 256, lora: { id } } } })
        .pipe(Effect.flip)
      expect(stolen._tag).toBe("JobRefused")
      expect((yield* other.loras.list()).loras).toEqual([])

      // Once deleted, it cannot be rendered with.
      yield* client.loras.delete({ params: { id } })
      expect((yield* client.loras.list()).loras).toEqual([])
      const gone = yield* client.jobs
        .submit({ payload: { input: { task: "image", prompt: "x", width: 256, height: 256, lora: { id } } } })
        .pipe(Effect.flip)
      expect(gone._tag).toBe("JobRefused")
    })
  ))
