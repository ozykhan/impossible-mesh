import type { JobInput, JobOutput } from "@impossible-mesh/protocol"
import { Effect } from "effect"

// What this worker can run. Each task kind gets a backend here.
export const capabilities = { tasks: ["echo"] } as const

export const runTask = Effect.fn("runTask")(function* (input: JobInput): Effect.fn.Return<JobOutput> {
  switch (input.task) {
    case "echo": {
      yield* Effect.sleep(input.delayMs ?? 0)
      return { task: "echo", text: input.text }
    }
  }
})
