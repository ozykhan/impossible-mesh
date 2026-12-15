import { afterAll, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import {
  type AssignedFile,
  ImageHeader,
  type JobId,
  type MoodboardId,
  Png,
  type ProgressReport,
  Safetensors,
  type TrainInput
} from "@impossible-mesh/protocol"
import { ConfigProvider, Effect, Layer } from "effect"
import { Digest } from "effect/crypto"
import { FetchHttpClient } from "effect/http"
import { type JobContext, ModelFailed, Tasks } from "../src/Tasks.ts"
import { configFor, defaultConfig, parseProgress } from "../src/Train.ts"

// The stand-ins for mflux-train, mflux-generate-flux2 and mflux's Python go
// first on the PATH, so the worker finds them as it would the real ones.
const standIn = join(import.meta.dir, "fixtures", "stand-in")
const path = process.env.PATH
process.env.PATH = `${standIn}:${path}`
const home = mkdtempSync(join(tmpdir(), "impossible-mesh-train-"))
const log = join(home, "stand-in.log")
process.env.STAND_IN_LOG = log
afterAll(() => {
  process.env.PATH = path
  delete process.env.STAND_IN_LOG
  rmSync(home, { recursive: true, force: true })
})
beforeEach(() => {
  rmSync(log, { force: true })
  delete process.env.STAND_IN_STOP_AT
  delete process.env.STAND_IN_SECONDS_PER_STEP
  delete process.env.STAND_IN_SCORE_FAIL
})

const TasksLive = Tasks.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      BunServices.layer,
      Digest.layerWebCrypto,
      FetchHttpClient.layer,
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          WORKER_SEARCH: "off",
          WORKER_DEVICE: "Test Machine",
          WORKER_HOME: home,
          WORKER_TRAIN: "on",
          IMAGE_LORA: "on",
          TRAIN_MIN_MEMORY_GB: "0",
          TRAIN_MIN_FREE_GB: "0",
          TRAIN_PYTHON: join(standIn, "python")
        })
      )
    )
  )
)
const runTasks = <A, E>(effect: Effect.Effect<A, E, Tasks>) => Effect.runPromise(Effect.provide(effect, TasksLive))

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
const standInLog = () => readFileSync(log, "utf8").trim().split("\n")

// What the coordinator would hand the worker for a moodboard of 20: 16 images
// to train on, with captions, and 4 held out. The job's "coordinator" serves
// them from memory and keeps what is uploaded.
const fakeJob = (jobId: string, files: ReadonlyArray<{ readonly file: AssignedFile; readonly bytes: Uint8Array }>) => {
  const fetched: Array<string> = []
  const uploads: Array<{ readonly bytes: Uint8Array; readonly sha256: string }> = []
  const reports: Array<ProgressReport> = []
  const job: JobContext = {
    jobId: jobId as JobId,
    files: files.map(({ file }) => file),
    fetch: (file) =>
      Effect.sync(() => {
        fetched.push(file.name)
        return files.find((entry) => entry.file.name === file.name)!.bytes
      }),
    upload: (bytes, hash) => Effect.sync(() => void uploads.push({ bytes, sha256: hash })),
    progress: (report) => Effect.sync(() => void reports.push(report))
  }
  return { job, fetched, uploads, reports }
}

const picture = (seed: number) => {
  const rgb = new Uint8Array(32 * 32 * 3).map((_, i) => (i * seed * 31) % 251)
  return Png.encodeRgb(32, 32, rgb)
}

const moodboard = (trigger: string) =>
  Array.from({ length: 20 }, (_, n) => {
    const bytes = picture(n + 1)
    const heldOut = n % 5 === 0
    const file: AssignedFile = {
      name: `${String(n).padStart(2, "0")}.png`,
      role: heldOut ? "heldout" : "train",
      ...(heldOut ? {} : { caption: `picture ${n}, in the style of ${trigger}` }),
      sha256: sha256(bytes),
      bytes: bytes.length,
      url: `/workers/files/job/${n}`
    }
    return { file, bytes }
  })

const trainInput = (steps: number): TrainInput => ({
  task: "train",
  moodboard: "4b0f1d2e-8a51-4c33-9d4e-2f5b6a7c8d9e" as MoodboardId,
  steps,
  trigger: "mshtestab",
  seed: 7
})

test("tqdm progress bars are read, slow or fast", () => {
  expect(parseProgress(" 12%|█▏        | 60/500 [08:18<1:00:51,  8.30s/it]")).toEqual({
    step: 60,
    of: 500,
    secondsPerStep: 8.3
  })
  expect(parseProgress("100%|██████████| 6/6 [00:01<00:00, 4.00it/s]")).toEqual({
    step: 6,
    of: 6,
    secondsPerStep: 0.25
  })
  expect(parseProgress("  0%|          | 0/500 [00:00<?, ?it/s]")).toEqual({ step: 0, of: 500 })
  expect(parseProgress("Loading model")).toBeUndefined()
})

test("a job's config keeps the operator's settings and sets its own data, seed and length", () => {
  const config = configFor(
    { ...defaultConfig("flux2-klein-base-4b"), monitoring: { plot_frequency: 1 }, low_ram: false },
    { data: "/jobs/1/data", output: "/jobs/1/output", seed: 7, epochs: 13 }
  )
  expect(config).toMatchObject({
    model: "flux2-klein-base-4b",
    data: "/jobs/1/data",
    seed: 7,
    low_ram: false,
    max_resolution: 512,
    quantize: 8,
    training_loop: { num_epochs: 13, batch_size: 1 },
    checkpoint: { output_path: "/jobs/1/output", save_frequency: 100 }
  })
  expect("monitoring" in config).toBe(false)
  const { targets } = (config as unknown as ReturnType<typeof defaultConfig>).lora_layers
  expect(targets).toHaveLength(14)
  expect(targets.every((target) => target.rank === 16)).toBe(true)
})

test("a worker with training on offers it, and LoRA renders, and says how much memory it has", () =>
  runTasks(
    Effect.gen(function* () {
      const capabilities = yield* (yield* Tasks).capabilities
      expect(capabilities.tasks).toEqual(["echo", "image", "train"])
      expect(capabilities.models).toEqual([
        expect.objectContaining({ task: "image", name: "flux2-klein-4b", lora: true })
      ])
      expect(capabilities.memoryGb).toBeGreaterThan(0)
      expect(capabilities.freeMemoryGb).toBeGreaterThan(0)
    })
  ))

test("a train job trains, test renders with and without the LoRA, scores it and uploads it", () =>
  runTasks(
    Effect.gen(function* () {
      const tasks = yield* Tasks
      const board = moodboard("mshtestab")
      const { job, reports, uploads } = fakeJob("2a7c9e1b-4d3f-4b6a-8c2d-1e0f9a8b7c6d", board)
      const result = yield* tasks.run(trainInput(208), job)
      if (result.output.task !== "train") throw new Error("not a train result")
      const { output } = result

      // mflux-train ran once on the 16 captioned images, 13 passes.
      expect(standInLog()[0]).toBe("config 16 images 208 steps")
      const directory = join(home, "train", job.jobId)
      const config = JSON.parse(readFileSync(join(directory, "config.json"), "utf8"))
      expect(config).toMatchObject({ data: join(directory, "data"), seed: 7, training_loop: { num_epochs: 13 } })
      expect(readFileSync(join(directory, "data", "01.txt"), "utf8")).toBe("picture 1, in the style of mshtestab")

      // Progress went to the coordinator, ending at the last step.
      expect(reports.length).toBeGreaterThan(10)
      expect(reports.at(-1)).toEqual({ step: 208, of: 208 })

      // The uploaded LoRA is the one the output names, and it was trained.
      expect(uploads).toHaveLength(1)
      const lora = uploads[0]!.bytes
      expect(output.lora).toEqual({ sha256: sha256(lora), bytes: lora.length, rank: 16 })
      expect(typeof Safetensors.checkLora(lora)).toBe("object")
      expect(output).toMatchObject({
        baseModel: "flux2-klein-base-4b",
        renderModel: "flux2-klein-4b",
        trigger: "mshtestab",
        steps: 208,
        seed: 7,
        resolution: 512,
        score: { model: "openai/clip-vit-base-patch32", styleWith: 0.81, styleWithout: 0.72 }
      })

      // Four prompts, each without and with the LoRA, at 512 pixels.
      expect(output.renders.map((render) => render.lora)).toEqual([false, true, false, true, false, true, false, true])
      expect(result.renders).toHaveLength(8)
      for (const [n, bytes] of (result.renders ?? []).entries()) {
        expect(sha256(bytes)).toBe(output.renders[n]!.sha256)
        expect(ImageHeader.read(bytes)).toEqual({ mime: "image/png", width: 512, height: 512 })
      }
      const renders = standInLog().filter((line) => line.startsWith("render"))
      expect(renders).toHaveLength(8)
      expect(renders[1]).toContain(", in the style of mshtestab")
      expect(renders[1]).toMatch(/lora .*final\/0000208_adapter\.safetensors 0\.75/)
      expect(renders[0]).toContain("no lora")

      // Once the coordinator has the result, the job's files go.
      yield* result.cleanup ?? Effect.void
      expect(yield* Effect.promise(() => Bun.file(join(directory, "config.json")).exists())).toBe(false)
    })
  ))

test("a train job cut off part way resumes from its last checkpoint", () =>
  runTasks(
    Effect.gen(function* () {
      const tasks = yield* Tasks
      const board = moodboard("mshtestab")
      const first = fakeJob("3b8d0f2c-5e4a-4c7b-9d3e-2f1a0b9c8d7e", board)

      // The Mac restarts after the checkpoint at step 100.
      process.env.STAND_IN_STOP_AT = "100"
      const crashed = yield* tasks.run(trainInput(208), first.job).pipe(Effect.flip)
      expect(crashed).toBeInstanceOf(ModelFailed)
      expect(first.uploads).toHaveLength(0)

      // The job comes back to it. It carries on from step 100 and fetches no
      // image again.
      delete process.env.STAND_IN_STOP_AT
      const second = fakeJob(first.job.jobId, board)
      const result = yield* tasks.run(trainInput(208), second.job)
      expect(standInLog().filter((line) => !line.startsWith("render"))).toEqual([
        "config 16 images 208 steps",
        "stopped at 100",
        "resume 100",
        "done 208 in output"
      ])
      expect(second.fetched).toEqual([])
      expect(second.reports[0]!.step).toBeGreaterThan(100)
      expect(result.output.task === "train" && result.output.steps).toBe(208)
      yield* result.cleanup ?? Effect.void
    })
  ))

test("training that crawls is given up, and a score that cannot be measured is left out", () =>
  runTasks(
    Effect.gen(function* () {
      const tasks = yield* Tasks
      const board = moodboard("mshtestab")

      process.env.STAND_IN_SECONDS_PER_STEP = "34"
      const slow = yield* tasks
        .run(trainInput(208), fakeJob("4c9e1a3d-6f5b-4d8c-8e4f-3a2b1c0d9e8f", board).job)
        .pipe(Effect.flip)
      expect(slow.message).toContain("34.0 s a step")

      delete process.env.STAND_IN_SECONDS_PER_STEP
      process.env.STAND_IN_SCORE_FAIL = "1"
      const { job, uploads } = fakeJob("5d0f2b4e-7a6c-4e9d-9f5a-4b3c2d1e0f9a", board)
      const result = yield* tasks.run(trainInput(208), job)
      expect(result.output.task === "train" && result.output.score).toBeNull()
      expect(uploads).toHaveLength(1)
      yield* result.cleanup ?? Effect.void
    })
  ))

test("an image in the style of a LoRA fetches it once, renders with it and says so", () =>
  runTasks(
    Effect.gen(function* () {
      const tasks = yield* Tasks
      const lora = Safetensors.write([
        { name: "a.lora_A.weight", shape: [2, 2], values: Float32Array.of(1, 2, 3, 4) },
        { name: "a.lora_B.weight", shape: [2, 2], values: Float32Array.of(1, 0, 0, 1) }
      ])
      const file: AssignedFile = {
        name: "6e1a3c5f-8b7d-4f0e-a1b6-5c4d3e2f1a0b.safetensors",
        role: "lora",
        sha256: sha256(lora),
        bytes: lora.length,
        url: "/workers/files/x/y"
      }
      const input = {
        task: "image",
        prompt: "a harbour",
        width: 512,
        height: 512,
        seed: 3,
        lora: { id: "6e1a3c5f-8b7d-4f0e-a1b6-5c4d3e2f1a0b" as JobId, scale: 0.6, trigger: "mshtestab" }
      } as const
      for (const id of ["7f2b4d6a-9c8e-4a1f-b2c7-6d5e4f3a2b1c", "8a3c5e7b-0d9f-4b2a-83d8-7e6f5a4b3c2d"]) {
        const { fetched, job } = fakeJob(id, [{ file, bytes: lora }])
        const result = yield* tasks.run(input, job)
        expect(result.output).toMatchObject({ task: "image", lora: { sha256: sha256(lora), scale: 0.6 } })
        // The second image uses the copy kept from the first.
        expect(fetched).toEqual(id.startsWith("7") ? [file.name] : [])
      }
      const render = standInLog().at(-1)!
      expect(render).toContain(`lora ${join(home, "loras", `${sha256(lora)}.safetensors`)} 0.6`)
      expect(render).toContain("prompt a harbour, in the style of mshtestab")
    })
  ))
