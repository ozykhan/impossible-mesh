import {
  type Assignment,
  Authorization,
  type Capabilities,
  type ImageOutput,
  type JobId,
  type JobInput,
  type JobOutput,
  MeshApi,
  Png,
  Signing
} from "@impossible-mesh/protocol"
import { PgliteClient, PgliteMigrator } from "@effect/sql-pglite"
import { Clock, Duration, Effect, Layer, ManagedRuntime, Option, type Scope } from "effect"
import { Digest, SecureRandom, Signature } from "effect/crypto"
import { HttpClientRequest, HttpServer } from "effect/http"
import { HttpApiMiddleware, HttpApiTest } from "effect/http-api"
import { SqlClient } from "effect/sql"
import {
  AccountsHandlers,
  AuthorizationLive,
  ChecksHandlers,
  JobsHandlers,
  LorasHandlers,
  MoodboardsHandlers,
  StatusHandlers,
  SystemHandlers,
  WorkersHandlers
} from "../src/Http.ts"
import { Accounts } from "../src/Accounts.ts"
import { FileStore } from "../src/FileStore.ts"
import { ImageStore } from "../src/ImageStore.ts"
import { JobQueue } from "../src/JobQueue.ts"
import { Ledger } from "../src/Ledger.ts"
import { migrations } from "../src/Migrations.ts"
import { ImageSettings, LedgerSettings, QueueSettings, VerificationSettings } from "../src/Settings.ts"
import { Status } from "../src/Status.ts"
import { Training } from "../src/Training.ts"
import { Verification } from "../src/Verification.ts"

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
  prices: { echo: 10, image: 50, search: 20, train: 15 },
  loraImagePrice: 80,
  feePercent: 10,
  signUpWindow: Duration.hours(24),
  signUpsPerAddress: 10_000,
  signUpsInTotal: 10_000,
  clientAddressHeader: Option.none()
}

// Nothing is re-run and nodes are slashed 100 credits, unless a test file says
// otherwise when it makes its harness.
export const verificationSettings: VerificationSettings = {
  rerunPercent: 0,
  maxReruns: 2,
  slashCredits: 100,
  strikesToBan: 2,
  canaryEvery: Duration.hours(1),
  checkExpiry: Duration.hours(1),
  imageMatchBits: 16,
  searchMatchPercent: 50
}

const handlersLive = (verification: VerificationSettings) =>
  Layer.mergeAll(
    SystemHandlers,
    AccountsHandlers,
    JobsHandlers,
    MoodboardsHandlers,
    LorasHandlers,
    WorkersHandlers,
    ChecksHandlers,
    StatusHandlers
  ).pipe(
    Layer.provideMerge(AuthorizationLive),
    // The status report is worked out afresh on every read.
    Layer.provideMerge(Status.make(Duration.zero)),
    Layer.provideMerge(JobQueue.layer),
    Layer.provideMerge(Training.layer),
    Layer.provideMerge(Verification.layer),
    Layer.provideMerge(Accounts.layer),
    Layer.provideMerge(Ledger.layer),
    // Images are kept in the database, as on a coordinator without a bucket.
    Layer.provideMerge(ImageStore.database),
    Layer.provideMerge(FileStore.database),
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
    Layer.provideMerge(Layer.succeed(VerificationSettings, verification)),
    Layer.provideMerge(HttpServer.layerServices)
  )

type Provided = Layer.Success<ReturnType<typeof handlersLive>>

// One runtime for a whole test file, so its database starts once. Each file
// makes its own and disposes it when the file is done.
export const makeHarness = (verification: Partial<VerificationSettings> = {}) => {
  const runtime = ManagedRuntime.make(handlersLive({ ...verificationSettings, ...verification }))
  return {
    run: <A, E>(effect: Effect.Effect<A, E, Provided | Scope.Scope>) => runtime.runPromise(Effect.scoped(effect)),
    dispose: () => runtime.dispose()
  }
}

// A typed client wired straight to the handlers, with the same request
// encoding, routing and response decoding as a real server.
const makeClient = HttpApiTest.groups(MeshApi, [
  "system",
  "accounts",
  "jobs",
  "moodboards",
  "loras",
  "workers",
  "checks",
  "status"
])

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
  yield* sql`
    TRUNCATE ledger_entries, signups, image_blobs, images, checks, uploads, loras, moodboard_images, moodboards,
      files, jobs, canaries, nodes
  `
  yield* sql`DELETE FROM accounts WHERE kind <> 'treasury'`
})

// Move a job's lease into the past, as if its worker had gone quiet.
export const expireLease = Effect.fnUntraced(function* (id: JobId) {
  const sql = yield* SqlClient.SqlClient
  yield* sql`UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = ${id}`
})

// A worker with its own fresh keypair that speaks the worker endpoints. It is
// active and has just passed a canary, so it takes client jobs at once. A node
// made `new` starts on probation, like a real one.
export const makeNode = Effect.fnUntraced(function* (
  capabilities: Capabilities = { tasks: ["echo"] },
  options: { readonly standing?: "active" | "new" } = {}
) {
  const signature = yield* Signature.Signature
  const sql = yield* SqlClient.SqlClient
  const { privateKey, publicKey } = yield* signature.generateKeyPair(Signature.ed25519)
  const nodeId = yield* Signing.nodeIdOf(publicKey)
  if ((options.standing ?? "active") === "active") {
    yield* sql`
      INSERT INTO nodes (id, capabilities, first_seen_at, last_seen_at, standing, last_canary_at)
      VALUES (${nodeId}, ${JSON.stringify(capabilities)}::jsonb, now(), now(), 'active', now())
    `
  }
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
    // Hand in any result for a job the node holds, signed by the node.
    hand: Effect.fnUntraced(function* (
      assignment: Assignment,
      output: JobOutput,
      image?: Uint8Array,
      renders?: ReadonlyArray<Uint8Array>
    ) {
      return yield* client.workers.result({
        payload: {
          jobId: assignment.jobId,
          leaseToken: assignment.leaseToken,
          output,
          signature: yield* Signing.sign(
            privateKey,
            Signing.resultMessage(assignment.jobId, yield* Signing.hashOutput(output))
          ),
          ...(image === undefined ? {} : { image }),
          ...(renders === undefined ? {} : { renders })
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
  const rgb = new Uint8Array(width * height * 3)
  if (fill === "noise") {
    // getRandomValues fills at most 64 KiB at a time.
    for (let at = 0; at < rgb.length; at += 65_536) {
      crypto.getRandomValues(rgb.subarray(at, Math.min(rgb.length, at + 65_536)))
    }
  }
  return Png.encodeRgb(width, height, rgb)
}

// A field of soft blobs at several scales, the same for the same seed, with
// values from 0 to 1. It looks enough like a photograph for a perceptual hash.
const field = (width: number, height: number, seed: number): Float64Array => {
  let state = seed >>> 0 || 1
  const next = () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return state / 2 ** 32
  }
  const out = new Float64Array(width * height)
  let amplitude = 1
  let total = 0
  for (const cells of [4, 8, 16, 32, 64]) {
    const grid = Array.from({ length: (cells + 1) * (cells + 1) }, next)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const gx = (x / width) * cells
        const gy = (y / height) * cells
        const x0 = Math.floor(gx)
        const y0 = Math.floor(gy)
        const tx = gx - x0
        const ty = gy - y0
        const sx = tx * tx * (3 - 2 * tx)
        const sy = ty * ty * (3 - 2 * ty)
        const at = (cx: number, cy: number) => grid[cy * (cells + 1) + cx]!
        const top = at(x0, y0) * (1 - sx) + at(x0 + 1, y0) * sx
        const bottom = at(x0, y0 + 1) * (1 - sx) + at(x0 + 1, y0 + 1) * sx
        out[y * width + x] = out[y * width + x]! + (top * (1 - sy) + bottom * sy) * amplitude
      }
    }
    total += amplitude
    amplitude *= 0.55
  }
  return out.map((value) => value / total)
}

// A picture made from `seed`. Two nodes that make the same image should send
// the same picture, or nearly: `drift` blends in that share of another picture,
// as a different machine might.
export const makePicture = (width: number, height: number, seed: number, drift = 0): Uint8Array => {
  const rgb = new Uint8Array(width * height * 3)
  for (let channel = 0; channel < 3; channel++) {
    const base = field(width, height, seed * 3 + channel)
    const other = drift > 0 ? field(width, height, seed * 3 + channel + 1_000_003) : base
    for (let pixel = 0; pixel < width * height; pixel++) {
      const value = (base[pixel]! * (1 - drift) + other[pixel]! * drift) * 255
      rgb[pixel * 3 + channel] = Math.max(0, Math.min(255, (value - 128) * 2.2 + 128))
    }
  }
  return Png.encodeRgb(width, height, rgb)
}

// What a node says about an image it made for `input`.
export const imageOutputFor = (input: JobInput, bytes: Uint8Array): ImageOutput => {
  if (input.task !== "image") {
    throw new Error("not an image job")
  }
  const header = Png.decode(bytes)
  return {
    task: "image",
    image: {
      sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
      mime: "image/png",
      width: header?.width ?? 0,
      height: header?.height ?? 0,
      bytes: bytes.length
    },
    model: input.model ?? "flux2-klein-4b",
    seed: input.seed ?? 0,
    steps: input.steps ?? 4,
    ms: 1000
  }
}
