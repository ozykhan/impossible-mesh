import { BunRuntime, BunServices } from "@effect/platform-bun"
import { type Assignment, type ProgressReport, SearchDefaultLimit, Signing } from "@impossible-mesh/protocol"
import { Clock, Console, Data, Duration, Effect, FileSystem, Layer, Ref, Runtime, Schedule } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Digest, SecureRandom, Signature } from "effect/crypto"
import { FetchHttpClient } from "effect/http"
import { CheatTasks } from "./Cheat.ts"
import { Coordinator } from "./Coordinator.ts"
import { Identity } from "./Identity.ts"
import { Settings } from "./Settings.ts"
import { type JobContext, ModelFailed, Tasks } from "./Tasks.ts"

// How long the coordinator may hold a poll open. Kept under 30 seconds so the
// request sits well inside proxy timeouts.
const pollWaitSeconds = 25

const poll = Effect.gen(function* () {
  const coordinator = yield* Coordinator
  const identity = yield* Identity
  const capabilities = yield* (yield* Tasks).capabilities
  const timestamp = yield* Clock.currentTimeMillis
  const signature = yield* Signing.sign(identity.privateKey, Signing.pollMessage(timestamp))
  const { assignment } = yield* coordinator
    .poll({ nodeId: identity.nodeId, capabilities, timestamp, signature, waitSeconds: pollWaitSeconds })
    .pipe(Effect.timeout(Duration.seconds(pollWaitSeconds + 15)))
  return assignment
})

// Try a few times when the coordinator cannot be reached.
const retryUnreachable = <A, E extends { readonly _tag: string }, R>(self: Effect.Effect<A, E, R>) =>
  Effect.retry(self, {
    schedule: Schedule.exponential("500 millis"),
    times: 3,
    while: (error) => error._tag === "CoordinatorUnreachable"
  })

const runAssignment = Effect.fn("runAssignment")(function* (assignment: Assignment) {
  const coordinator = yield* Coordinator
  const identity = yield* Identity
  const tasks = yield* Tasks
  const digest = yield* Digest.Digest
  const { jobId, leaseToken } = assignment
  yield* Effect.logInfo(`job ${jobId} leased: ${assignment.input.task}`)

  // How far the job has got, for the next heartbeat.
  const progress = yield* Ref.make<ProgressReport | undefined>(undefined)

  // Keep the lease alive while the task runs. A heartbeat that cannot reach
  // the coordinator is tried again on the next tick. One that comes back with
  // LeaseLost ends the job here, because the coordinator has given it away.
  const heartbeats = Effect.gen(function* () {
    const report = yield* Ref.get(progress)
    yield* coordinator.heartbeat({ jobId, leaseToken, ...(report === undefined ? {} : { progress: report }) })
  }).pipe(
    Effect.catchTag("CoordinatorUnreachable", (error) =>
      Effect.logWarning(`heartbeat for job ${jobId} failed: ${error.message}`)
    ),
    Effect.delay(Duration.millis(assignment.heartbeatIntervalMs)),
    Effect.forever
  )

  // The job's files come through the coordinator, or straight from the
  // bucket, and a train job's LoRA goes up the same way. A file that does not
  // arrive whole fails the job.
  const transferFailed = (error: { readonly message: string }) => new ModelFailed({ message: error.message })
  const job: JobContext = {
    jobId,
    files: assignment.files ?? [],
    fetch: (file) =>
      coordinator.download(file.url, leaseToken).pipe(
        retryUnreachable,
        Effect.mapError(transferFailed),
        Effect.flatMap((bytes) =>
          Effect.gen(function* () {
            if ((yield* digest.digestHex(Digest.sha256, bytes)) !== file.sha256) {
              return yield* new ModelFailed({ message: `${file.name} did not arrive whole` })
            }
            return bytes
          })
        )
      ),
    upload: (bytes, sha256) =>
      Effect.gen(function* () {
        const link = yield* coordinator.uploadLink({ jobId, leaseToken, sha256, bytes: bytes.length })
        for (const part of link.parts) {
          yield* coordinator
            .upload(part.url, leaseToken, bytes.subarray(part.offset, part.offset + part.length))
            .pipe(retryUnreachable)
        }
        yield* Effect.logInfo(`job ${jobId}: uploaded the LoRA, ${(bytes.length / 1024 / 1024).toFixed(1)} MB`)
      }).pipe(
        Effect.catchTags({
          CoordinatorUnreachable: (error) => Effect.fail(transferFailed(error)),
          LeaseLost: () => Effect.fail(new ModelFailed({ message: "The lease was lost before the LoRA was uploaded" }))
        })
      ),
    progress: (report) => Ref.set(progress, report)
  }

  // A model that fails is reported, so the job fails now instead of when the
  // lease runs out.
  const result = yield* Effect.raceFirst(tasks.run(assignment.input, job), heartbeats).pipe(
    Effect.catchTag("ModelFailed", (error) =>
      Effect.logWarning(`job ${jobId} failed: ${error.message}`).pipe(
        Effect.andThen(coordinator.fail({ jobId, leaseToken, reason: error.message.slice(0, 2_000) })),
        retryUnreachable,
        Effect.as(null)
      )
    )
  )
  if (result === null) {
    return
  }

  const outputHash = yield* Signing.hashOutput(result.output)
  const signature = yield* Signing.sign(identity.privateKey, Signing.resultMessage(jobId, outputHash))
  const { earned } = yield* coordinator
    .result({
      jobId,
      leaseToken,
      output: result.output,
      signature,
      ...(result.image === undefined ? {} : { image: result.image }),
      ...(result.renders === undefined ? {} : { renders: result.renders })
    })
    .pipe(retryUnreachable)
  yield* Effect.logInfo(`job ${jobId} done, earned ${earned} credits`)
  if (result.cleanup !== undefined) {
    yield* result.cleanup
  }
})

// The coordinator banned this node's key. The worker says so once and exits
// with an error, without a stack trace.
class Banned extends Data.TaggedError("Banned") {
  override readonly [Runtime.errorReported] = false
}

// Ask for work, do it, repeat. Almost nothing here is fatal: a coordinator
// that is down or a job that goes wrong is logged, and the worker asks again.
// Only a ban stops the worker, since the coordinator will never give this
// node's key another job.
const workLoop = poll.pipe(
  Effect.flatMap((assignment) => (assignment === null ? Effect.void : runAssignment(assignment))),
  Effect.catchTags({
    LeaseLost: (error) => Effect.logWarning(`lost the lease on job ${error.jobId}, dropping it`),
    InvalidOutput: (error) =>
      Effect.logWarning(`the coordinator refused the result of job ${error.jobId}: ${error.message}`)
  }),
  Effect.catchIf(
    (error) => error._tag !== "NodeBanned",
    (error) => Effect.logWarning(`${error._tag}: ${error.message}`).pipe(Effect.andThen(Effect.sleep("2 seconds")))
  ),
  Effect.forever,
  Effect.catchTag("NodeBanned", (error) =>
    Effect.logError(error.message).pipe(Effect.andThen(Effect.fail(new Banned())))
  )
)

const CryptoLive = Layer.mergeAll(Signature.layerWebCrypto, Digest.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto)
)

// The tasks this machine runs. Search reaches the engines over fetch.
const TasksLive = Tasks.layer.pipe(Layer.provide(Layer.mergeAll(CryptoLive, FetchHttpClient.layer)))

// What every command that talks to the network needs: this node's key, a way
// to reach the coordinator and the tasks it runs. Built when a command runs,
// so `--help` touches nothing. The settings come first, so their questions are
// answered before anything else starts or logs.
const nodeLive = (tasks: typeof TasksLive) =>
  Layer.mergeAll(Coordinator.layer, Identity.layer, tasks).pipe(
    Layer.provide(Settings.layer),
    Layer.provideMerge(CryptoLive)
  )
const NodeLive = nodeLive(TasksLive)

// `worker`: join the network and serve jobs until stopped. `--cheat` makes it
// the deliberately bad worker that verification is meant to catch.
const serve = Command.make(
  "worker",
  {
    cheat: Flag.Boolean("cheat").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Return wrong results on purpose, to watch the network catch and ban this node")
    )
  },
  ({ cheat }) => workLoop.pipe(Effect.provide(nodeLive(cheat ? CheatTasks.pipe(Layer.provide(CryptoLive)) : TasksLive)))
).pipe(Command.withDescription("Join the network and serve jobs"))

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

// `worker try-image <prompt>`: make one image here, without the network, to
// check that the model runs on this machine. The first run downloads the
// model's weights, which takes a while.
const tryImage = Command.make(
  "try-image",
  {
    prompt: Argument.String("prompt"),
    output: Flag.String("output").pipe(Flag.withDefault("image.png"), Flag.withDescription("Where to save the image")),
    width: Flag.Int("width").pipe(Flag.withDefault(1024)),
    height: Flag.Int("height").pipe(Flag.withDefault(1024)),
    seed: Flag.Int("seed").pipe(Flag.withDefault(42))
  },
  Effect.fn(function* ({ height, output, prompt, seed, width }) {
    const tasks = yield* Tasks
    const fs = yield* FileSystem.FileSystem
    const result = yield* tasks.run({ task: "image", prompt, width, height, seed })
    if (result.image === undefined || result.output.task !== "image") {
      return yield* Console.error("The task made no image")
    }
    yield* fs.writeFile(output, result.image)
    yield* Console.log(`saved ${output}: ${result.output.image.width}x${result.output.image.height}`)
    yield* Console.log(`model ${result.output.model}, ${result.output.steps} steps, ${result.output.ms} ms`)
  }, Effect.provide(TasksLive))
).pipe(Command.withDescription("Make one image on this machine, to check that the model works"))

// `worker try-search <query>`: run one search here, without the network, to
// check that DuckDuckGo answers this machine.
const trySearch = Command.make(
  "try-search",
  {
    query: Argument.String("query"),
    limit: Flag.Int("limit").pipe(Flag.withDefault(SearchDefaultLimit), Flag.withDescription("The most results"))
  },
  Effect.fn(function* ({ limit, query }) {
    const tasks = yield* Tasks
    const result = yield* tasks.run({ task: "search", query, limit })
    if (result.output.task !== "search") {
      return yield* Console.error("The task made no search results")
    }
    const { output } = result
    for (const [index, item] of output.results.entries()) {
      yield* Console.log(
        `${index + 1}. ${item.title}\n   ${item.url}${item.snippet === "" ? "" : `\n   ${item.snippet}`}`
      )
    }
    yield* Console.log(`${output.engine}, ${output.results.length} results, ${output.ms} ms`)
  }, Effect.provide(TasksLive))
).pipe(Command.withDescription("Run one search on this machine, to check that DuckDuckGo answers it"))

serve.pipe(
  Command.withSubcommands([apiKey, tryImage, trySearch]),
  Command.run({ version: "0.0.0" }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain
)
