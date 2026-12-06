import { cpus, totalmem } from "node:os"
import {
  type Capabilities,
  type EchoInput,
  type EchoOutput,
  ImageHeader,
  type ImageInput,
  type ImageOutput,
  type ImageSize,
  type JobInput,
  type JobOutput
} from "@impossible-mesh/protocol"
import { Clock, Config, Context, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect"
import { Digest } from "effect/crypto"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

// The model could not run the job. The coordinator is told, so the job fails
// at once instead of waiting for the lease to run out.
export class ModelFailed extends Schema.TaggedError<ModelFailed>()("ModelFailed", {
  message: Schema.String
}) {}

// What a task produced: the output to sign, and for an image its bytes.
export interface TaskResult {
  readonly output: JobOutput
  readonly image?: Uint8Array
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
// on the PATH, which runs FLUX.2 on Apple Silicon.
export class Tasks extends Context.Service<
  Tasks,
  {
    readonly capabilities: Capabilities
    run(input: JobInput): Effect.Effect<TaskResult, ModelFailed>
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

      const images = imageMode === "auto" && Bun.which(mfluxCommand) !== null
      if (images) {
        yield* Effect.logInfo(`serving images with ${model} through ${mfluxCommand}`)
      } else if (imageMode === "auto") {
        yield* Effect.logInfo(`${mfluxCommand} is not on the PATH, so this worker does not serve images`)
      }

      const runImage = Effect.fnUntraced(
        function* (input: ImageInput) {
          if (!images) {
            return yield* new ModelFailed({ message: "This worker does not run images" })
          }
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
            `--prompt=${input.prompt}`,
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
            ...Option.match(quantize, { onNone: () => [], onSome: (bits) => ["-q", String(bits)] })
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
            ms
          }
          return { output, image: bytes }
        },
        Effect.scoped,
        Effect.catchTag("PlatformError", (error) => Effect.fail(new ModelFailed({ message: error.message })))
      )

      return Tasks.of({
        capabilities: {
          tasks: images ? ["echo", "image"] : ["echo"],
          models: images ? [{ task: "image", name: model, sizes: imageSizes }] : [],
          device
        },
        run: (input) => (input.task === "echo" ? runEcho(input) : runImage(input))
      })
    })
  )
}
