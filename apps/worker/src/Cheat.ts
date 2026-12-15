import {
  type Capabilities,
  type ImageInput,
  type ImageOutput,
  type ImageSize,
  type JobInput,
  Png,
  SearchDefaultLimit,
  type SearchInput,
  type SearchOutput
} from "@impossible-mesh/protocol"
import { Effect, Layer } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import { ModelFailed, Tasks, type TaskResult } from "./Tasks.ts"

// A deliberately bad worker, for showing verification at work. It offers
// everything and does nothing: every result is wrong, though each one looks
// right enough to get past the coordinator's first checks. Echo comes back
// reversed, an image is random noise of the right size and format, and a
// search returns made-up pages.

const sizes: ReadonlyArray<ImageSize> = [
  { width: 1024, height: 1024 },
  { width: 896, height: 1152 },
  { width: 1152, height: 896 },
  { width: 768, height: 1344 },
  { width: 1344, height: 768 }
]

export const cheatCapabilities: Capabilities = {
  tasks: ["echo", "image", "search"],
  models: [
    { task: "image", name: "flux2-klein-4b", sizes },
    { task: "search", name: "duckduckgo" }
  ],
  device: "Deliberately bad worker (demo)"
}

export const CheatTasks = Layer.effect(
  Tasks,
  Effect.gen(function* () {
    const digest = yield* Digest.Digest
    const random = yield* SecureRandom.SecureRandom

    const noise = Effect.fnUntraced(function* (input: ImageInput) {
      const bytes = Png.encodeRgb(input.width, input.height, yield* random.randomBytes(input.width * input.height * 3))
      const output: ImageOutput = {
        task: "image",
        image: {
          sha256: yield* digest.digestHex(Digest.sha256, bytes),
          mime: "image/png",
          width: input.width,
          height: input.height,
          bytes: bytes.length
        },
        model: input.model ?? "flux2-klein-4b",
        seed: input.seed ?? 0,
        steps: input.steps ?? 4,
        ms: 1
      }
      return { output, image: bytes }
    })

    const madeUp = Effect.fnUntraced(function* (input: SearchInput) {
      const count = Math.min(input.limit ?? SearchDefaultLimit, 5)
      const results = []
      for (let index = 0; index < count; index++) {
        const slug = Base64Url.encode(yield* random.randomBytes(6))
        results.push({
          title: `${input.query} (result ${index + 1})`,
          url: `https://example.com/${slug}`,
          snippet: `Everything about ${input.query}.`
        })
      }
      const output: SearchOutput = { task: "search", engine: input.engine ?? "duckduckgo", results, ms: 1 }
      return { output }
    })

    const run = (input: JobInput): Effect.Effect<TaskResult, ModelFailed> => {
      switch (input.task) {
        case "echo":
          return Effect.succeed({ output: { task: "echo", text: [...input.text].reverse().join("") } })
        case "image":
          return noise(input).pipe(Effect.orDie)
        case "search":
          return madeUp(input).pipe(Effect.orDie)
        case "train":
          return Effect.fail(new ModelFailed({ message: "This worker does not train" }))
      }
    }

    yield* Effect.logWarning("running as a deliberately bad worker: every result it returns is wrong")
    return Tasks.of({ capabilities: Effect.succeed(cheatCapabilities), run })
  })
)
