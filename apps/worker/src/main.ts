import { BunRuntime, BunServices } from "@effect/platform-bun"
import { type Assignment, Signing } from "@impossible-mesh/protocol"
import { Clock, Console, Duration, Effect, Layer, Schedule } from "effect"
import { Command } from "effect/cli"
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
  const { earned } = yield* coordinator.result({ jobId, leaseToken, output, signature }).pipe(
    Effect.retry({
      schedule: Schedule.exponential("500 millis"),
      times: 3,
      while: (error) => error._tag === "CoordinatorUnreachable"
    })
  )
  yield* Effect.logInfo(`job ${jobId} done, earned ${earned} credits`)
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

// What every command needs: this node's key and a way to reach the
// coordinator. Built when a command runs, so `--help` touches nothing.
const NodeLive = Layer.mergeAll(Coordinator.layer, Identity.layer).pipe(Layer.provideMerge(CryptoLive))

// `worker`: join the network and serve jobs until stopped.
const serve = Command.make("worker", {}, () => Layer.launch(WorkLoop.pipe(Layer.provide(NodeLive)))).pipe(
  Command.withDescription("Join the network and serve jobs")
)

// `worker api-key`: what this node earns goes to its own account. This asks
// the coordinator for an API key to that account, so the credits can be spent
// on jobs like any other account's. The request is signed with the node's key.
const apiKey = Command.make(
  "api-key",
  {},
  Effect.fn(function* () {
    const coordinator = yield* Coordinator
    const identity = yield* Identity
    const timestamp = yield* Clock.currentTimeMillis
    const signature = yield* Signing.sign(identity.privateKey, Signing.apiKeyMessage(timestamp))
    const account = yield* coordinator.apiKey({ nodeId: identity.nodeId, timestamp, signature })
    yield* Console.log(`account  ${account.accountId}`)
    yield* Console.log(`balance  ${account.balance} credits`)
    yield* Console.log(`api key  ${account.apiKey}`)
    yield* Console.log("Keep the key safe: it is shown once, and it replaces any key this node was given before.")
  }, Effect.provide(NodeLive))
).pipe(Command.withDescription("Get an API key for spending the credits this node has earned"))

serve.pipe(
  Command.withSubcommands([apiKey]),
  Command.run({ version: "0.0.0" }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain
)
