import { BunRuntime, BunServices } from "@effect/platform-bun"
import { type Assignment, Signing } from "@impossible-mesh/protocol"
import { Clock, Duration, Effect, Layer, Schedule } from "effect"
import { Digest, SecureRandom, Signature } from "effect/crypto"
import { Coordinator } from "./Coordinator.ts"
import { Identity } from "./Identity.ts"
import { capabilities, runTask } from "./Tasks.ts"

// How long the coordinator may hold a poll open. Kept under 30 seconds so the
// request sits well inside proxy timeouts.
const pollWaitSeconds = 25

const poll = Effect.gen(function* () {
  const coordinator = yield* Coordinator
  const identity = yield* Identity
  const timestamp = yield* Clock.currentTimeMillis
  const signature = yield* Signing.sign(identity.privateKey, Signing.pollMessage(timestamp))
  const { assignment } = yield* coordinator
    .poll({ nodeId: identity.nodeId, capabilities, timestamp, signature, waitSeconds: pollWaitSeconds })
    .pipe(Effect.timeout(Duration.seconds(pollWaitSeconds + 15)))
  return assignment
})

const runAssignment = Effect.fn("runAssignment")(function* (assignment: Assignment) {
  const coordinator = yield* Coordinator
  const identity = yield* Identity
  const { jobId, leaseToken } = assignment
  yield* Effect.logInfo(`job ${jobId} leased`)

  // Keep the lease alive while the task runs. A heartbeat that cannot reach
  // the coordinator is tried again on the next tick. One that comes back with
  // LeaseLost ends the job here, because the coordinator has given it away.
  const heartbeats = coordinator.heartbeat({ jobId, leaseToken }).pipe(
    Effect.catchTag("CoordinatorUnreachable", (error) =>
      Effect.logWarning(`heartbeat for job ${jobId} failed: ${error.message}`)
    ),
    Effect.delay(Duration.millis(assignment.heartbeatIntervalMs)),
    Effect.forever
  )

  const output = yield* Effect.raceFirst(runTask(assignment.input), heartbeats)

  const outputHash = yield* Signing.hashOutput(output)
  const signature = yield* Signing.sign(identity.privateKey, Signing.resultMessage(jobId, outputHash))
  yield* coordinator.result({ jobId, leaseToken, output, signature }).pipe(
    Effect.retry({
      schedule: Schedule.exponential("500 millis"),
      times: 3,
      while: (error) => error._tag === "CoordinatorUnreachable"
    })
  )
  yield* Effect.logInfo(`job ${jobId} done`)
})

// Ask for work, do it, repeat. Nothing here is fatal: a coordinator that is
// down or a job that goes wrong is logged, and the worker asks again.
const WorkLoop = Layer.effectDiscard(
  Effect.gen(function* () {
    const step = poll.pipe(
      Effect.flatMap((assignment) => (assignment === null ? Effect.void : runAssignment(assignment))),
      Effect.catchTag("LeaseLost", (error) => Effect.logWarning(`lost the lease on job ${error.jobId}, dropping it`)),
      Effect.catch((error) =>
        Effect.logWarning(`${error._tag}: ${error.message}`).pipe(Effect.andThen(Effect.sleep("2 seconds")))
      )
    )
    yield* Effect.forkScoped(Effect.forever(step))
  })
)

const CryptoLive = Layer.mergeAll(Signature.layerWebCrypto, Digest.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto)
)

const WorkerLive = WorkLoop.pipe(
  Layer.provide([Coordinator.layer, Identity.layer]),
  Layer.provide(CryptoLive),
  Layer.provide(BunServices.layer)
)

Layer.launch(WorkerLive).pipe(BunRuntime.runMain)
