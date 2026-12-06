import { expect, test } from "bun:test"
import { ImageHeader } from "@impossible-mesh/protocol"
import { Effect, Layer } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { CheatTasks } from "../src/Cheat.ts"
import { Tasks } from "../src/Tasks.ts"

const CheatLive = CheatTasks.pipe(Layer.provide(Layer.mergeAll(Digest.layerWebCrypto, SecureRandom.layerWebCrypto)))
const runCheat = <A, E>(effect: Effect.Effect<A, E, Tasks>) => Effect.runPromise(Effect.provide(effect, CheatLive))

test("the bad worker offers everything", () =>
  runCheat(
    Effect.gen(function* () {
      const capabilities = yield* (yield* Tasks).capabilities
      expect(capabilities.tasks).toEqual(["echo", "image", "search"])
    })
  ))

test("its results are wrong but look right", () =>
  runCheat(
    Effect.gen(function* () {
      const tasks = yield* Tasks
      expect((yield* tasks.run({ task: "echo", text: "abc" })).output).toEqual({ task: "echo", text: "cba" })

      const image = yield* tasks.run({ task: "image", prompt: "a cat", width: 256, height: 512, seed: 9, steps: 4 })
      const bytes = image.image ?? new Uint8Array()
      expect(ImageHeader.read(bytes)).toEqual({ mime: "image/png", width: 256, height: 512 })
      expect(ImageHeader.looksBlank({ width: 256, height: 512 }, bytes.length)).toBe(false)
      expect(image.output).toMatchObject({ task: "image", seed: 9, steps: 4, model: "flux2-klein-4b" })

      const search = yield* tasks.run({ task: "search", query: "python programming language", limit: 10 })
      expect(
        search.output.task === "search" && search.output.results.every((r) => r.url.startsWith("https://example.com/"))
      ).toBe(true)
    })
  ))
