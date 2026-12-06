import { Authorization, type Capabilities, type JobId, MeshApi, Signing } from "@impossible-mesh/protocol"
import { PgliteClient, PgliteMigrator } from "@effect/sql-pglite"
import { Clock, Duration, Effect, Layer, ManagedRuntime, type Scope } from "effect"
import { Digest, SecureRandom, Signature } from "effect/crypto"
import { HttpClientRequest, HttpServer } from "effect/http"
import { HttpApiMiddleware, HttpApiTest } from "effect/http-api"
import { SqlClient } from "effect/sql"
import { AccountsHandlers, AuthorizationLive, JobsHandlers, SystemHandlers, WorkersHandlers } from "../src/Http.ts"
import { JobQueue } from "../src/JobQueue.ts"
import { migrations } from "../src/Migrations.ts"
import { QueueSettings } from "../src/Settings.ts"

const CryptoLive = Layer.mergeAll(Signature.layerWebCrypto, Digest.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto)
)

// A real Postgres running inside the test process, so the queue's SQL is
// exercised without a database server.
const SqlLive = PgliteMigrator.layer({ loader: migrations }).pipe(Layer.provideMerge(PgliteClient.layer()))

// Polls are held for at most two seconds and look at the queue often, so the
// tests stay fast.
const SettingsLive = Layer.succeed(QueueSettings, {
  leaseDuration: Duration.seconds(30),
  maxAttempts: 2,
  maxPollWait: Duration.seconds(2),
  pollInterval: Duration.millis(20),
  sweepInterval: Duration.seconds(5),
  maxClockSkew: Duration.minutes(1)
})

const HandlersLive = Layer.mergeAll(SystemHandlers, AccountsHandlers, JobsHandlers, WorkersHandlers).pipe(
  Layer.provideMerge(AuthorizationLive),
  Layer.provideMerge(JobQueue.layer),
  Layer.provideMerge(SqlLive),
  Layer.provideMerge(CryptoLive),
  Layer.provideMerge(SettingsLive),
  Layer.provideMerge(HttpServer.layerServices)
)

// One runtime for the whole test file, so the database starts once.
export const runtime = ManagedRuntime.make(HandlersLive)

type Provided = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

export const run = <A, E>(effect: Effect.Effect<A, E, Provided | Scope.Scope>) =>
  runtime.runPromise(Effect.scoped(effect))

// A typed client wired straight to the handlers, with the same request
// encoding, routing and response decoding as a real server.
const makeClient = HttpApiTest.groups(MeshApi, ["system", "accounts", "jobs", "workers"])

// Sends `apiKey` as the bearer token on every request that needs one.
const withApiKey = (apiKey: string) =>
  HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
    next(HttpClientRequest.bearerToken(request, apiKey))
  )

export const clientFor = (apiKey: string) => makeClient.pipe(Effect.provide(withApiKey(apiKey)))

// Sign up and return a client that uses the new account's API key.
export const signUp = Effect.gen(function* () {
  const anonymous = yield* clientFor("")
  const account = yield* anonymous.accounts.create()
  return { account, client: yield* clientFor(account.apiKey) }
})

export const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`TRUNCATE jobs, nodes, accounts`
})

// Move a job's lease into the past, as if its worker had gone quiet.
export const expireLease = Effect.fnUntraced(function* (id: JobId) {
  const sql = yield* SqlClient.SqlClient
  yield* sql`UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = ${id}`
})

// A worker with its own fresh keypair that speaks the worker endpoints.
export const makeNode = Effect.fnUntraced(function* (capabilities: Capabilities = { tasks: ["echo"] }) {
  const signature = yield* Signature.Signature
  const { privateKey, publicKey } = yield* signature.generateKeyPair(Signature.ed25519)
  const nodeId = yield* Signing.nodeIdOf(publicKey)
  const client = yield* clientFor("")

  const signedPoll = Effect.fnUntraced(function* (waitSeconds: number = 0) {
    const timestamp = yield* Clock.currentTimeMillis
    return {
      nodeId,
      capabilities,
      timestamp,
      signature: yield* Signing.sign(privateKey, Signing.pollMessage(timestamp)),
      waitSeconds
    }
  })

  return {
    nodeId,
    privateKey,
    signedPoll,
    poll: Effect.fnUntraced(function* (waitSeconds: number = 0) {
      const { assignment } = yield* client.workers.poll({ payload: yield* signedPoll(waitSeconds) })
      return assignment
    }),
    signResult: Effect.fnUntraced(function* (jobId: JobId, output: unknown) {
      return yield* Signing.sign(privateKey, Signing.resultMessage(jobId, yield* Signing.hashOutput(output)))
    })
  }
})
