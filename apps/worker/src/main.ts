import { NodeRuntime } from "@effect/platform-node"
import { Effect, Layer, Schedule } from "effect"
import { Coordinator } from "./Coordinator.ts"

// Placeholder for the real poll loop: check that the coordinator is reachable,
// then keep checking. A failed check is logged and tried again on the next
// tick, so the worker survives a coordinator restart.
const CoordinatorCheck = Layer.effectDiscard(
  Effect.gen(function* () {
    const coordinator = yield* Coordinator

    const check = coordinator.health().pipe(
      Effect.flatMap((health) => Effect.logInfo(`coordinator is ${health.status}`)),
      Effect.catch((error) => Effect.logWarning(`coordinator unreachable: ${error._tag}`))
    )

    yield* Effect.forkScoped(check.pipe(Effect.repeat(Schedule.spaced("10 seconds"))))
  })
)

Layer.launch(CoordinatorCheck.pipe(Layer.provide(Coordinator.layer))).pipe(NodeRuntime.runMain)
