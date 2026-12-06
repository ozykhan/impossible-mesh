import { deflateSync } from "node:zlib"
import {
  type Assignment,
  Authorization,
  type Capabilities,
  type JobId,
  MeshApi,
  Signing
} from "@impossible-mesh/protocol"
import { PgliteClient, PgliteMigrator } from "@effect/sql-pglite"
import { Clock, Duration, Effect, Layer, ManagedRuntime, Option, type Scope } from "effect"
import { Digest, SecureRandom, Signature } from "effect/crypto"
import { HttpClientRequest, HttpServer } from "effect/http"
import { HttpApiMiddleware, HttpApiTest } from "effect/http-api"
import { SqlClient } from "effect/sql"
import { AccountsHandlers, AuthorizationLive, JobsHandlers, SystemHandlers, WorkersHandlers } from "../src/Http.ts"
import { Accounts } from "../src/Accounts.ts"
import { ImageStore } from "../src/ImageStore.ts"
import { JobQueue } from "../src/JobQueue.ts"
import { Ledger } from "../src/Ledger.ts"
import { migrations } from "../src/Migrations.ts"
import { ImageSettings, LedgerSettings, QueueSettings } from "../src/Settings.ts"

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
  maxClockSkew: Duration.minutes(1),
  onlineWindow: Duration.minutes(1)
})

// Round numbers that are easy to check by eye: an echo job costs 10 credits,
// of which the network keeps 1, an image 50 and a search 20. Sign-ups are not
// rationed unless a test says so.
export const ledgerSettings: LedgerSettings = {
  starterCredits: 100,
  prices: { echo: 10, image: 50, search: 20 },
  feePercent: 10,
  signUpWindow: Duration.hours(24),
  signUpsPerAddress: 10_000,
  signUpsInTotal: 10_000,
  clientAddressHeader: Option.none()
}

const HandlersLive = Layer.mergeAll(SystemHandlers, AccountsHandlers, JobsHandlers, WorkersHandlers).pipe(
  Layer.provideMerge(AuthorizationLive),
  Layer.provideMerge(JobQueue.layer),
  Layer.provideMerge(Accounts.layer),
  Layer.provideMerge(Ledger.layer),
  // Images are kept in the database, as on a coordinator without a bucket.
  Layer.provideMerge(ImageStore.database),
  Layer.provideMerge(SqlLive),
  Layer.provideMerge(CryptoLive),
  Layer.provideMerge(SettingsLive),
  Layer.provideMerge(Layer.succeed(LedgerSettings, ledgerSettings)),
  Layer.provideMerge(
    Layer.succeed(ImageSettings, {
      sizes: [
        { width: 256, height: 256 },
        { width: 256, height: 512 }
      ],
      retention: Duration.hours(24),
      maxBytes: 1024 * 1024,
      linkLifetime: Duration.minutes(5)
    })
  ),
  Layer.provideMerge(HttpServer.layerServices)
)

type Provided = Layer.Success<typeof HandlersLive>

// One runtime for a whole test file, so its database starts once. Each file
// makes its own and disposes it when the file is done.
export const makeHarness = () => {
  const runtime = ManagedRuntime.make(HandlersLive)
  return {
    run: <A, E>(effect: Effect.Effect<A, E, Provided | Scope.Scope>) => runtime.runPromise(Effect.scoped(effect)),
    dispose: () => runtime.dispose()
  }
}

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

// Empty the database, keeping the treasury account that a migration made.
export const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`TRUNCATE ledger_entries, signups, image_blobs, images, jobs, nodes`
  yield* sql`DELETE FROM accounts WHERE kind <> 'treasury'`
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
    }),
    // Run the echo job the node was assigned and hand in the result.
    finish: Effect.fnUntraced(function* (assignment: Assignment) {
      if (assignment.input.task !== "echo") {
        return yield* Effect.die(new Error("finish only runs echo jobs"))
      }
      const output = { task: "echo", text: assignment.input.text } as const
      return yield* client.workers.result({
        payload: {
          jobId: assignment.jobId,
          leaseToken: assignment.leaseToken,
          output,
          signature: yield* Signing.sign(
            privateKey,
            Signing.resultMessage(assignment.jobId, yield* Signing.hashOutput(output))
          )
        }
      })
    }),
    // Ask for an API key to the node's own account.
    apiKey: Effect.gen(function* () {
      const timestamp = yield* Clock.currentTimeMillis
      return yield* client.workers.apiKey({
        payload: { nodeId, timestamp, signature: yield* Signing.sign(privateKey, Signing.apiKeyMessage(timestamp)) }
      })
    })
  }
})

// A PNG of the given size: random pixels, so it looks like a picture to the
// blank check, or a single flat colour, so it looks blank.
export const makePng = (width: number, height: number, fill: "noise" | "flat" = "noise"): Uint8Array => {
  const chunk = (type: string, data: Uint8Array) => {
    const body = new Uint8Array(4 + data.length)
    body.set(new TextEncoder().encode(type), 0)
    body.set(data, 4)
    const out = new Uint8Array(12 + data.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length)
    out.set(body, 4)
    view.setUint32(8 + data.length, Bun.hash.crc32(body))
    return out
  }
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header.set([8, 2, 0, 0, 0], 8) // 8 bits per channel, RGB
  // Each row starts with its filter type, 0 for none.
  const rows = new Uint8Array(height * (1 + width * 3))
  if (fill === "noise") {
    // getRandomValues fills at most 64 KiB at a time.
    for (let at = 0; at < rows.length; at += 65_536) {
      crypto.getRandomValues(rows.subarray(at, Math.min(rows.length, at + 65_536)))
    }
    for (let row = 0; row < height; row++) rows[row * (1 + width * 3)] = 0
  }
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", new Uint8Array(deflateSync(rows))),
    chunk("IEND", new Uint8Array(0))
  ]
  const png = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    png.set(part, offset)
    offset += part.length
  }
  return png
}
