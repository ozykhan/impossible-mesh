import { cpus, homedir, totalmem } from "node:os"
import {
  type Capabilities,
  type EchoInput,
  type EchoOutput,
  ImageHeader,
  type ImageInput,
  type ImageOutput,
  type ImageSize,
  type JobInput,
  type JobOutput,
  LoraDefaultScale,
  type ModelInfo,
  SearchDefaultLimit,
  type SearchInput,
  type SearchOutput,
  type TaskKind
} from "@impossible-mesh/protocol"
import { Clock, Config, Context, Duration, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect"
import { Digest } from "effect/crypto"
import { HttpClient } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import * as Search from "./Search.ts"
import { type JobContext, makeTrainer, memoryGb, ModelFailed, trainCommand } from "./Train.ts"

export { type JobContext, ModelFailed } from "./Train.ts"

// What a task produced: the output to sign, for an image its bytes, and for a
// train job its test renders and what to delete once the coordinator has the
// result.
export interface TaskResult {
  readonly output: JobOutput
  readonly image?: Uint8Array
  readonly renders?: ReadonlyArray<Uint8Array>
  readonly cleanup?: Effect.Effect<void>
}

// The sizes this worker offers for images: the ones the coordinator accepts by
// default, about one megapixel each.
const imageSizes: ReadonlyArray<ImageSize> = [
  { width: 1024, height: 1024 },
  { width: 896, height: 1152 },
  { width: 1152, height: 896 },
  { width: 768, height: 1344 },
  { width: 1344, height: 768 }
]

// mflux's command for FLUX.2 models. https://github.com/filipstrand/mflux
const mfluxCommand = "mflux-generate-flux2"

// How much of the model's own output to pass on when it fails.
const failureLines = 20

// After a search fails this worker stops offering search for this long, so a
// machine DuckDuckGo has blocked stops taking search jobs for a while instead
// of failing every one.
const engineRest = Duration.minutes(10)

// What this worker tells DuckDuckGo it is.
const defaultUserAgent = "Mozilla/5.0 (compatible; impossible-mesh-worker/0.0.0)"

// Rounded to a tenth of a GB, for the coordinator.
const tenths = (value: number) => Math.round(value * 10) / 10

// The machine this worker runs on, as shown on receipts: "Apple M2 Pro, 32 GB".
const describeDevice = () => {
  const cpu = cpus()[0]?.model.trim() ?? "Unknown CPU"
  return `${cpu}, ${Math.round(totalmem() / 1024 ** 3)} GB`
}

const runEcho = Effect.fnUntraced(function* (input: EchoInput) {
  yield* Effect.sleep(input.delayMs ?? 0)
  return { output: { task: "echo", text: input.text } satisfies EchoOutput }
})

// The tasks this worker runs, and how. Echo always works. Images need mflux
// on the PATH, which runs FLUX.2 on Apple Silicon. Search uses DuckDuckGo and
// needs no key.
export class Tasks extends Context.Service<
  Tasks,
  {
    // What this worker offers now. Search is left out for a while after a
    // search fails.
    readonly capabilities: Effect.Effect<Capabilities>
    // `job` reaches the coordinator for the job's files. A job that needs
    // none can run without it, as `try-image` does.
    run(input: JobInput, job?: JobContext): Effect.Effect<TaskResult, ModelFailed>
  }
>()("@impossible-mesh/worker/Tasks") {
  static readonly layer = Layer.effect(
    Tasks,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const digest = yield* Digest.Digest
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      // "auto" serves images when mflux is installed, "off" never does.
      const imageMode = yield* Config.Literals(["auto", "off"], "WORKER_IMAGES").pipe(Config.withDefault("auto"))
      const model = yield* Config.NonEmptyString("IMAGE_MODEL").pipe(Config.withDefault("flux2-klein-4b"))
      const defaultSteps = yield* Config.Int("IMAGE_STEPS").pipe(Config.withDefault(4))
      // Quantizing the model to this many bits uses less memory and is a
      // little faster, at some cost to the image. mflux takes 3, 4, 5, 6 or 8.
      const quantize = yield* Config.option(Config.Literals([3, 4, 5, 6, 8], "IMAGE_QUANTIZE"))
      const device = yield* Config.NonEmptyString("WORKER_DEVICE").pipe(Config.withDefault(describeDevice()))
      // "auto" searches with DuckDuckGo, "off" never searches.
      const searchMode = yield* Config.Literals(["auto", "off"], "WORKER_SEARCH").pipe(Config.withDefault("auto"))
      const userAgent = yield* Config.NonEmptyString("SEARCH_USER_AGENT").pipe(Config.withDefault(defaultUserAgent))
      const http = yield* HttpClient.HttpClient
      // Training a LoRA is opt-in: it holds the machine for an hour or more.
      const trainMode = yield* Config.Literals(["on", "off"], "WORKER_TRAIN").pipe(Config.withDefault("off"))
      const trainMinMemory = yield* Config.Number("TRAIN_MIN_MEMORY_GB").pipe(Config.withDefault(24))
      const trainMinFree = yield* Config.Number("TRAIN_MIN_FREE_GB").pipe(Config.withDefault(16))
      // "auto" renders with a LoRA on a machine with 24 GB or more: a LoRA
      // render at 512 pixels peaked at 16.4 GB on a Mac mini M4 Pro.
      const loraMode = yield* Config.Literals(["auto", "on", "off"], "IMAGE_LORA").pipe(Config.withDefault("auto"))
      const home = yield* Config.NonEmptyString("WORKER_HOME").pipe(
        Config.withDefault(path.join(homedir(), ".impossible-mesh"))
      )
      const templatePath = yield* Config.option(Config.NonEmptyString("TRAIN_CONFIG"))
      const loraCacheGb = yield* Config.Number("LORA_CACHE_GB").pipe(Config.withDefault(2))
      const trainOptions = {
        home,
        baseModel: yield* Config.NonEmptyString("TRAIN_MODEL").pipe(Config.withDefault("flux2-klein-base-4b")),
        renderModel: model,
        renderCommand: mfluxCommand,
        renderSteps: defaultSteps,
        quantize,
        template: Option.none<Record<string, unknown>>(),
        secondsPerStep: yield* Config.Number("TRAIN_SECONDS_PER_STEP").pipe(Config.withDefault(8.3)),
        slowFactor: 2.5,
        python: yield* Config.option(Config.NonEmptyString("TRAIN_PYTHON")),
        clipModel: yield* Config.NonEmptyString("CLIP_MODEL").pipe(Config.withDefault("openai/clip-vit-base-patch32")),
        loraScale: LoraDefaultScale
      }
      if (Option.isSome(templatePath)) {
        const text = yield* fs.readFileString(templatePath.value).pipe(Effect.orDie)
        trainOptions.template = Option.some(JSON.parse(text) as Record<string, unknown>)
      }

      const images = imageMode === "auto" && Bun.which(mfluxCommand, { PATH: process.env.PATH ?? "" }) !== null
      if (images) {
        yield* Effect.logInfo(`serving images with ${model} through ${mfluxCommand}`)
      } else if (imageMode === "auto") {
        yield* Effect.logInfo(`${mfluxCommand} is not on the PATH, so this worker does not serve images`)
      }

      // Rendering with a LoRA takes more memory than a plain image.
      const memory = memoryGb()
      const loras = images && (loraMode === "on" || (loraMode === "auto" && memory.total >= 24))
      if (loras) {
        yield* Effect.logInfo("rendering images with LoRAs too")
      }

      // Training needs mflux-train, images (to test render the LoRA), and a
      // machine big enough. Whether there is memory free is asked again
      // before every poll.
      let training = false
      if (trainMode === "on") {
        if (Bun.which(trainCommand, { PATH: process.env.PATH ?? "" }) === null) {
          yield* Effect.logWarning(
            `WORKER_TRAIN is on, but ${trainCommand} is not on the PATH, so this worker does not train`
          )
        } else if (!loras) {
          yield* Effect.logWarning(
            "WORKER_TRAIN is on, but this worker cannot render with a LoRA, so it does not train"
          )
        } else if (memory.total < trainMinMemory) {
          yield* Effect.logWarning(
            `WORKER_TRAIN is on, but this machine has ${Math.round(memory.total)} GB, under the ${trainMinMemory} GB training needs`
          )
        } else {
          training = true
          yield* Effect.logInfo(`training LoRAs with ${trainOptions.baseModel} when ${trainMinFree} GB are free`)
        }
      }
      const trainer = yield* makeTrainer(trainOptions)
      yield* trainer.sweep

      // LoRAs this worker rendered with, kept by their SHA-256 so the next
      // image in the same style does not fetch it again. The ones used longest
      // ago go when the cache passes its size.
      const loraCache = path.join(home, "loras")
      const cachedLora = Effect.fnUntraced(function* (job: JobContext | undefined, sha256: string) {
        const file = job?.files.find((candidate) => candidate.role === "lora" && candidate.sha256 === sha256)
        const cached = path.join(loraCache, `${sha256}.safetensors`)
        if (yield* fs.exists(cached)) {
          const now = new Date()
          yield* fs.utimes(cached, now, now)
          return cached
        }
        if (job === undefined || file === undefined) {
          return yield* new ModelFailed({ message: "The job names a LoRA but came without its file" })
        }
        const bytes = yield* job.fetch(file)
        yield* fs.makeDirectory(loraCache, { recursive: true })
        yield* fs.writeFile(cached, bytes)
        const entries = []
        for (const name of yield* fs.readDirectory(loraCache)) {
          const info = yield* fs.stat(path.join(loraCache, name))
          entries.push({
            name,
            size: Number(info.size),
            used: Option.getOrElse(info.mtime, () => new Date(0)).getTime()
          })
        }
        let total = entries.reduce((sum, entry) => sum + entry.size, 0)
        for (const entry of entries.sort((a, b) => a.used - b.used)) {
          if (total <= loraCacheGb * 1024 ** 3 || entry.name === `${sha256}.safetensors`) continue
          yield* fs.remove(path.join(loraCache, entry.name))
          total -= entry.size
        }
        return cached
      })

      const runImage = Effect.fnUntraced(
        function* (input: ImageInput, job?: JobContext) {
          if (!images) {
            return yield* new ModelFailed({ message: "This worker does not run images" })
          }
          if (input.lora !== undefined && !loras) {
            return yield* new ModelFailed({ message: "This worker does not render with LoRAs" })
          }
          // The LoRA's file is the one the coordinator listed for the job.
          const loraFile = input.lora === undefined ? undefined : job?.files.find((file) => file.role === "lora")
          if (input.lora !== undefined && loraFile === undefined) {
            return yield* new ModelFailed({ message: "The job names a LoRA but came without its file" })
          }
          const loraPath = loraFile === undefined ? undefined : yield* cachedLora(job, loraFile.sha256)
          const loraScale = input.lora?.scale ?? LoraDefaultScale
          // A LoRA answers to its trigger word, as it was trained.
          const prompt =
            input.lora?.trigger === undefined ? input.prompt : `${input.prompt}, in the style of ${input.lora.trigger}`
          if (input.model !== undefined && input.model !== model) {
            return yield* new ModelFailed({ message: `This worker runs ${model}, not ${input.model}` })
          }
          // The coordinator always fills in the seed before queueing.
          const seed = input.seed ?? 0
          const steps = input.steps ?? defaultSteps
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "impossible-mesh-" })
          const file = path.join(directory, "image.png")
          const args = [
            "--model",
            model,
            // Passed as one argument, so a prompt that starts with a dash is
            // not read as a flag.
            `--prompt=${prompt}`,
            "--width",
            String(input.width),
            "--height",
            String(input.height),
            "--seed",
            String(seed),
            "--steps",
            String(steps),
            "--output",
            file,
            ...Option.match(quantize, { onNone: () => [], onSome: (bits) => ["-q", String(bits)] }),
            ...(loraPath === undefined ? [] : ["--lora", loraPath, String(loraScale)])
          ]

          const startedAt = yield* Clock.currentTimeMillis
          // The process is killed if the job is taken away while it runs.
          const handle = yield* spawner.spawn(ChildProcess.make(mfluxCommand, args))
          const lines = yield* handle.all.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.tap((line) => Effect.logDebug(`[mflux] ${line}`)),
            Stream.runCollect
          )
          const exitCode = yield* handle.exitCode
          const ms = (yield* Clock.currentTimeMillis) - startedAt
          if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
            const tail = lines.slice(-failureLines).join("\n").trim()
            return yield* new ModelFailed({
              message: `${mfluxCommand} exited with code ${exitCode}${tail === "" ? "" : `:\n${tail}`}`
            })
          }

          const bytes = yield* fs.readFile(file)
          const header = ImageHeader.read(bytes)
          if (header === undefined) {
            return yield* new ModelFailed({ message: `${mfluxCommand} did not write a PNG, JPEG or WebP image` })
          }
          const output: ImageOutput = {
            task: "image",
            image: {
              sha256: yield* digest.digestHex(Digest.sha256, bytes),
              mime: header.mime,
              width: header.width,
              height: header.height,
              bytes: bytes.length
            },
            model,
            seed,
            steps,
            ...(loraFile === undefined ? {} : { lora: { sha256: loraFile.sha256, scale: loraScale } }),
            ms
          }
          return { output, image: bytes }
        },
        Effect.scoped,
        Effect.catchTag("PlatformError", (error) => Effect.fail(new ModelFailed({ message: error.message })))
      )

      const engine = searchMode === "auto" ? Search.duckDuckGo(http, userAgent) : undefined
      if (engine !== undefined) {
        yield* Effect.logInfo(`searching with ${engine.name}`)
      }

      // When search may be offered again after a failure.
      let restingUntil = 0
      const searching = Effect.map(Clock.currentTimeMillis, (now) => engine !== undefined && restingUntil <= now)

      const runSearch = Effect.fnUntraced(function* (input: SearchInput) {
        if (engine === undefined || !(yield* searching)) {
          return yield* new ModelFailed({ message: "This worker is not searching right now" })
        }
        if (input.engine !== undefined && input.engine !== engine.name) {
          return yield* new ModelFailed({ message: `This worker searches with ${engine.name}, not ${input.engine}` })
        }
        const startedAt = yield* Clock.currentTimeMillis
        const results = yield* engine.search(input.query, input.limit ?? SearchDefaultLimit).pipe(
          Effect.tapError((error) =>
            Effect.gen(function* () {
              restingUntil = (yield* Clock.currentTimeMillis) + Duration.toMillis(engineRest)
              yield* Effect.logWarning(`${error.message}. Not searching for ${Duration.format(engineRest)}`)
            })
          ),
          Effect.mapError((error) => new ModelFailed({ message: error.message }))
        )
        const output: SearchOutput = {
          task: "search",
          engine: engine.name,
          results,
          ms: (yield* Clock.currentTimeMillis) - startedAt
        }
        return { output }
      })

      const capabilities = Effect.map(searching, (search): Capabilities => {
        const tasks: Array<TaskKind> = ["echo"]
        const models: Array<ModelInfo> = []
        if (images) {
          tasks.push("image")
          models.push({ task: "image", name: model, sizes: imageSizes, ...(loras ? { lora: true } : {}) })
        }
        if (search && engine !== undefined) {
          tasks.push("search")
          models.push({ task: "search", name: engine.name })
        }
        // Train only while enough memory is free: another app may be using
        // it now.
        const now = memoryGb()
        if (training && now.free >= trainMinFree) {
          tasks.push("train")
        }
        return { tasks, models, device, memoryGb: tenths(now.total), freeMemoryGb: tenths(now.free) }
      })

      return Tasks.of({
        capabilities,
        run: (input, job) => {
          switch (input.task) {
            case "echo":
              return runEcho(input)
            case "image":
              return runImage(input, job)
            case "search":
              return runSearch(input)
            case "train":
              if (!training || job === undefined) {
                return Effect.fail(new ModelFailed({ message: "This worker does not train" }))
              }
              return trainer.train(input, job)
          }
        }
      })
    })
  )
}
