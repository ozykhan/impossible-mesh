import {
  type AccountId,
  type Assignment,
  type Capabilities,
  ImageHeader,
  ImageMime,
  type ImageOutput,
  ImageNotFound,
  InsufficientCredits,
  InvalidOutput,
  InvalidSignature,
  Job,
  JobErrorCode,
  JobId,
  JobInput,
  JobNotFound,
  JobOutput,
  JobRefused,
  JobStatus,
  type LeaseToken,
  LeaseLost,
  type ProgressReport,
  ModelInfo,
  NetworkStatus,
  NodeId,
  NodeStanding,
  type ResultResponse,
  SearchDefaultLimit,
  type SearchOutput,
  Sha256Hex,
  SignatureText,
  Signing,
  type SubmitJob,
  TaskKind,
  type TrainOutput,
  UnsupportedImageSize,
  Verification as VerificationStatus
} from "@impossible-mesh/protocol"
import { Context, DateTime, Duration, Effect, Layer, Option, Schema } from "effect"
import { Digest, SecureRandom, Signature } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import { SqlClient } from "effect/sql"
import { Accounts } from "./Accounts.ts"
import { fingerprintOf } from "./Fingerprint.ts"
import { ImageStore, type StoredImage } from "./ImageStore.ts"
import { Ledger } from "./Ledger.ts"
import { TREASURY_ACCOUNT_ID } from "./Migrations.ts"
import { ImageSettings, LedgerSettings, QueueSettings, TrainSettings } from "./Settings.ts"
import { type CheckedLora, Training } from "./Training.ts"
import { Verification } from "./Verification.ts"

// How far a train job has got, as kept in the database: the node's last
// report and when it came, in milliseconds since the epoch.
export const ProgressRow = Schema.Struct({
  step: Schema.Int,
  of: Schema.Int,
  secondsPerStep: Schema.NullOr(Schema.Finite),
  updatedAt: Schema.Finite
})
type ProgressRow = typeof ProgressRow.Type

export const progressOf = (row: ProgressRow | null) =>
  row === null
    ? null
    : {
        step: row.step,
        of: row.of,
        etaSeconds: row.secondsPerStep === null ? null : Math.round((row.of - row.step) * row.secondsPerStep),
        updatedAt: DateTime.makeUnsafe(row.updatedAt)
      }

const JobRow = Schema.Struct({
  id: JobId,
  status: JobStatus,
  input: JobInput,
  attempts: Schema.Int,
  created_at: Schema.DateTimeUtcFromDate,
  queue_position: Schema.NullOr(Schema.Int),
  leased_by: Schema.NullOr(NodeId),
  leased_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  expires_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  allowed_nodes: Schema.NullOr(Schema.Array(NodeId)),
  client_ref: Schema.NullOr(Schema.String),
  output: Schema.NullOr(JobOutput),
  output_hash: Schema.NullOr(Sha256Hex),
  signature: Schema.NullOr(SignatureText),
  completed_by: Schema.NullOr(NodeId),
  completed_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  completed_device: Schema.NullOr(Schema.String),
  price: Schema.Int,
  fee: Schema.NullOr(Schema.Int),
  error_code: Schema.NullOr(JobErrorCode),
  error_message: Schema.NullOr(Schema.String),
  verification: VerificationStatus,
  progress: Schema.NullOr(ProgressRow)
})

const decodeJobRow = Schema.decodeUnknownEffect(JobRow)

const toJob = (row: typeof JobRow.Type): Job => ({
  id: row.id,
  status: row.status,
  input: row.input,
  attempts: row.attempts,
  createdAt: row.created_at,
  queuePosition: row.status === "queued" ? row.queue_position : null,
  leasedBy: row.status === "leased" ? row.leased_by : null,
  leasedAt: row.status === "leased" ? row.leased_at : null,
  expiresAt: row.expires_at,
  nodes: row.allowed_nodes,
  clientRef: row.client_ref,
  price: row.price,
  // A job that fails is refunded in the same step that fails it, and so is a
  // job whose result failed a check.
  refunded: (row.status === "failed" || row.verification === "failed") && row.price > 0,
  output: row.output,
  receipt:
    row.status === "done" && row.completed_by && row.output_hash && row.signature && row.leased_at && row.completed_at
      ? {
          nodeId: row.completed_by,
          device: row.completed_device,
          outputHash: row.output_hash,
          signature: row.signature,
          startedAt: row.leased_at,
          completedAt: row.completed_at,
          charged: row.price,
          paidToNode: row.price - (row.fee ?? 0),
          fee: row.fee ?? 0
        }
      : null,
  verification: row.verification,
  error:
    row.status === "failed" && row.error_code !== null
      ? { code: row.error_code, message: row.error_message ?? "" }
      : null,
  progress: progressOf(row.progress)
})

const NodeRow = Schema.Struct({
  id: NodeId,
  capabilities: Schema.Struct({
    tasks: Schema.Array(Schema.String),
    models: Schema.optional(Schema.Array(ModelInfo)),
    device: Schema.optional(Schema.String)
  }),
  last_seen_at: Schema.DateTimeUtcFromDate,
  busy: Schema.Boolean,
  standing: NodeStanding
})

const decodeNodeRows = Schema.decodeUnknownEffect(Schema.Array(NodeRow))
const isTaskKind = Schema.is(TaskKind)

const ImageRow = Schema.Struct({
  task: TaskKind,
  status: JobStatus,
  mime: Schema.NullOr(ImageMime),
  deleted_at: Schema.NullOr(Schema.DateTimeUtcFromDate)
})

const decodeImageRows = Schema.decodeUnknownEffect(Schema.Array(ImageRow))

// What is wrong with a search result, if anything. No results is a fair
// answer, since some queries match nothing.
const checkSearch = (input: JobInput, output: SearchOutput): string | undefined => {
  if (input.task !== "search") {
    return "The job is not a search job"
  }
  if (input.engine !== undefined && output.engine !== input.engine) {
    return `The results come from ${output.engine}, but the job asked for ${input.engine}`
  }
  const limit = input.limit ?? SearchDefaultLimit
  if (output.results.length > limit) {
    return `There are ${output.results.length} results, but the job asked for at most ${limit}`
  }
  if (new Set(output.results.map((result) => result.url)).size !== output.results.length) {
    return "The results list the same page more than once"
  }
  return undefined
}

// The image a node handed in, checked and ready to store.
interface CheckedImage {
  readonly output: ImageOutput
  readonly bytes: Uint8Array
}

// A failed job and the credits held for it, so they can be refunded.
interface FailedRow {
  readonly id: JobId
  readonly account_id: AccountId
  readonly price: number
}

// The job queue and its leases, kept in Postgres, and the credits that move
// with each job.
//
// A job is leased to one node at a time. The node keeps the lease alive with
// heartbeats. If the heartbeats stop, the lease runs out and `sweep` puts the
// job back in the queue, or fails it once it has used up its attempts.
//
// The job's price is held from the payer when the job is submitted. When a
// node delivers, the held credits are split between the node and the network's
// fee. When the job fails, for whatever reason, they go back to the payer. Each
// of those happens in one transaction with the job's change of status, so
// credits can neither vanish nor be paid twice.
export class JobQueue extends Context.Service<
  JobQueue,
  {
    submit(
      accountId: AccountId,
      request: SubmitJob
    ): Effect.Effect<Job, InsufficientCredits | UnsupportedImageSize | JobRefused>
    get(accountId: AccountId, id: JobId): Effect.Effect<Job, JobNotFound>
    // Fail a job that has not finished as `cancelled`.
    cancel(accountId: AccountId, id: JobId): Effect.Effect<Job, JobNotFound>
    // Where to get the image of a finished image job.
    image(accountId: AccountId, id: JobId): Effect.Effect<StoredImage & { readonly mime: ImageMime }, ImageNotFound>
    // The credits held for the account's jobs that are still queued or running.
    held(accountId: AccountId): Effect.Effect<number>
    // Record that a node is alive and what it can run.
    seen(nodeId: NodeId, capabilities: Capabilities): Effect.Effect<void>
    // Lease the oldest queued job the node can run, if there is one.
    lease(nodeId: NodeId, capabilities: Capabilities): Effect.Effect<Option.Option<Assignment>>
    // Keep the lease, and for a train job record how far it has got.
    heartbeat(id: JobId, leaseToken: LeaseToken, progress?: ProgressReport): Effect.Effect<DateTime.Utc, LeaseLost>
    complete(
      id: JobId,
      leaseToken: LeaseToken,
      output: JobOutput,
      signature: SignatureText,
      image: Uint8Array | undefined,
      renders?: ReadonlyArray<Uint8Array>
    ): Effect.Effect<ResultResponse, LeaseLost | InvalidSignature | InvalidOutput>
    // The node holding the lease gave up on the job.
    fail(id: JobId, leaseToken: LeaseToken, reason: string): Effect.Effect<void, LeaseLost>
    // The nodes online now and the jobs waiting for them.
    readonly network: Effect.Effect<NetworkStatus>
    // Requeue or fail jobs whose lease ran out, and fail queued jobs that
    // expired.
    readonly sweep: Effect.Effect<{
      readonly requeued: number
      readonly failed: number
      readonly expired: number
      readonly timedOut: number
    }>
    // Delete the bytes of images kept longer than their retention.
    readonly purgeImages: Effect.Effect<number>
  }
>()("@impossible-mesh/coordinator/JobQueue") {
  static readonly layer = Layer.effect(
    JobQueue,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const random = yield* SecureRandom.SecureRandom
      const digest = yield* Digest.Digest
      const signer = yield* Signature.Signature
      const accounts = yield* Accounts
      const ledger = yield* Ledger
      const store = yield* ImageStore
      const verification = yield* Verification
      const training = yield* Training

      // A job as its account sees it, with its place in the queue.
      const selectJob = (accountId: AccountId, id: JobId) =>
        sql`
          SELECT j.*,
            CASE WHEN j.status = 'queued' THEN (
              SELECT count(*)::int FROM jobs q
              WHERE q.status = 'queued' AND q.task = j.task AND (q.created_at, q.id) < (j.created_at, j.id)
            ) END AS queue_position
          FROM jobs j
          WHERE j.id = ${id} AND j.account_id = ${accountId}
        `.pipe(
          Effect.flatMap((rows) =>
            rows[0] === undefined
              ? Effect.succeed(Option.none<Job>())
              : Effect.map(decodeJobRow(rows[0]), (row) => Option.some(toJob(row)))
          ),
          Effect.orDie
        )

      // Give the payers of failed jobs their credits back. Call it in the
      // transaction that failed the jobs.
      const refund = Effect.fnUntraced(function* (rows: ReadonlyArray<FailedRow>) {
        for (const job of rows) {
          yield* ledger.append({ accountId: job.account_id, kind: "refund", amount: job.price, jobId: job.id })
        }
      })

      const submit = Effect.fn("JobQueue.submit")(
        function* (accountId: AccountId, request: SubmitJob) {
          const settings = yield* LedgerSettings
          const imageSettings = yield* ImageSettings
          let input = request.input
          if (input.task === "image") {
            const { width, height } = input
            if (!imageSettings.sizes.some((size) => size.width === width && size.height === height)) {
              const listed = imageSettings.sizes.map((size) => `${size.width}x${size.height}`).join(", ")
              return yield* new UnsupportedImageSize({
                message: `The network makes images of ${listed}, not ${width}x${height}`,
                sizes: imageSettings.sizes
              })
            }
            // The seed is fixed before the job is queued, so whichever node
            // runs it, and any re-run, makes the same image.
            if (input.seed === undefined) {
              const bytes = yield* random.randomBytes(4)
              input = { ...input, seed: new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0) }
            }
          }
          // The limit is fixed before the job is queued too, so every node
          // that runs it is asked for the same number of results.
          if (input.task === "search" && input.limit === undefined) {
            input = { ...input, limit: SearchDefaultLimit }
          }
          // A LoRA must be the account's own, and a train job's moodboard
          // too. The steps, trigger word and seed of a train job are fixed
          // here, so its price is known.
          if (input.task === "image" && input.lora !== undefined) {
            input = yield* training.prepareLoraImage(accountId, input)
          }
          if (input.task === "train") {
            input = yield* training.prepareTrain(accountId, input)
          }
          const price =
            input.task === "train"
              ? settings.prices.train * (input.steps ?? 0)
              : input.task === "image" && input.lora !== undefined
                ? settings.loraImagePrice
                : settings.prices[input.task]
          const id = (yield* random.uuidV4()) as JobId
          const now = yield* DateTime.now
          const expiresAt =
            request.expiresInSeconds === undefined
              ? null
              : DateTime.toDate(DateTime.addDuration(now, Duration.seconds(request.expiresInSeconds)))

          return yield* sql.withTransaction(
            Effect.gen(function* () {
              // Two submissions at once must not both spend the same credits,
              // so the balance is read and spent while holding the account.
              // Holding it also makes a repeated client reference safe.
              yield* ledger.lock(accountId)
              if (request.clientRef !== undefined) {
                const existing = yield* sql<{ id: JobId }>`
                  SELECT id FROM jobs WHERE account_id = ${accountId} AND client_ref = ${request.clientRef}
                `
                if (existing[0] !== undefined) {
                  return Option.getOrThrow(yield* selectJob(accountId, existing[0].id))
                }
              }
              const balance = yield* ledger.balance(accountId)
              if (balance < price) {
                return yield* new InsufficientCredits({
                  message: `This job costs ${price} credits and the account has ${balance}`,
                  price,
                  balance
                })
              }
              yield* sql`
                INSERT INTO jobs (id, account_id, task, input, status, created_at, price, expires_at, allowed_nodes, client_ref)
                VALUES (
                  ${id}, ${accountId}, ${input.task}, ${JSON.stringify(input)}::jsonb, 'queued',
                  ${DateTime.toDate(now)}, ${price}, ${expiresAt},
                  ${request.nodes === undefined ? null : JSON.stringify(request.nodes)}::jsonb,
                  ${request.clientRef ?? null}
                )
              `
              if (input.task === "train") {
                yield* training.claimMoodboard(input.moodboard, id)
              }
              yield* ledger.append({ accountId, kind: "hold", amount: -price, jobId: id })
              return Option.getOrThrow(yield* selectJob(accountId, id))
            })
          )
        },
        Effect.catchTags({ SqlError: Effect.die })
      )

      const get = Effect.fn("JobQueue.get")(function* (accountId: AccountId, id: JobId) {
        const job = yield* selectJob(accountId, id)
        if (Option.isNone(job)) {
          return yield* new JobNotFound({ id })
        }
        return job.value
      })

      const cancel = Effect.fn("JobQueue.cancel")(function* (accountId: AccountId, id: JobId) {
        const now = DateTime.toDate(yield* DateTime.now)
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              // Clearing the lease token means the node working on the job gets
              // LeaseLost at its next heartbeat, and cannot hand in a result.
              const rows = yield* sql<FailedRow>`
              UPDATE jobs
              SET status = 'failed',
                  error_code = 'cancelled',
                  error_message = 'The job was cancelled',
                  completed_at = ${now},
                  lease_token = NULL,
                  lease_expires_at = NULL
              WHERE id = ${id} AND account_id = ${accountId} AND status IN ('queued', 'leased')
              RETURNING id, account_id, price
            `
              yield* refund(rows)
            })
          )
          .pipe(Effect.orDie)
        return yield* get(accountId, id)
      })

      const image = Effect.fn("JobQueue.image")(function* (accountId: AccountId, id: JobId) {
        const rows = yield* sql`
          SELECT j.task, j.status, i.mime, i.deleted_at
          FROM jobs j LEFT JOIN images i ON i.job_id = j.id
          WHERE j.id = ${id} AND j.account_id = ${accountId}
        `.pipe(Effect.flatMap(decodeImageRows), Effect.orDie)
        const row = rows[0]
        const missing = (message: string) => new ImageNotFound({ id, message })
        if (row === undefined) {
          return yield* missing("There is no such job")
        }
        if (row.task !== "image") {
          return yield* missing("The job is not an image job")
        }
        if (row.status !== "done" || row.mime === null) {
          return yield* missing(`The job is ${row.status}, so it has no image yet`)
        }
        if (row.deleted_at !== null) {
          const settings = yield* ImageSettings
          return yield* missing(
            `The image was deleted. Images are kept for ${Duration.format(settings.retention)} after the job is done`
          )
        }
        const stored = yield* store.open(id).pipe(Effect.orDie)
        return { ...stored, mime: row.mime }
      })

      const held = Effect.fn("JobQueue.held")(function* (accountId: AccountId) {
        const rows = yield* sql<{ held: number }>`
          SELECT COALESCE(SUM(price), 0)::int AS held FROM jobs
          WHERE account_id = ${accountId} AND status IN ('queued', 'leased')
        `
        return rows[0]?.held ?? 0
      }, Effect.orDie)

      const seen = Effect.fn("JobQueue.seen")(function* (nodeId: NodeId, capabilities: Capabilities) {
        const now = DateTime.toDate(yield* DateTime.now)
        yield* sql`
          INSERT INTO nodes (id, capabilities, first_seen_at, last_seen_at)
          VALUES (${nodeId}, ${JSON.stringify(capabilities)}::jsonb, ${now}, ${now})
          ON CONFLICT (id) DO UPDATE
          SET capabilities = EXCLUDED.capabilities, last_seen_at = EXCLUDED.last_seen_at
        `
      }, Effect.orDie)

      const lease = Effect.fn("JobQueue.lease")(function* (nodeId: NodeId, capabilities: Capabilities) {
        if (capabilities.tasks.length === 0) {
          return Option.none<Assignment>()
        }
        const settings = yield* QueueSettings
        // A node on probation or in quarantine gets only the canaries made for
        // it, and a banned node gets nothing.
        const standing = Option.map(yield* verification.standing(nodeId), (node) => node.standing)
        if (Option.isNone(standing) || standing.value === "banned") {
          return Option.none<Assignment>()
        }
        yield* verification.prepareCanary(nodeId, capabilities)
        const onlyCanaries = standing.value !== "active"

        const trainSettings = yield* TrainSettings
        const now = yield* DateTime.now
        const leaseToken = Base64Url.encode(yield* random.randomBytes(32)) as LeaseToken
        // An image job that names a model only goes to a node that lists it
        // for images, and a search job that names an engine only to a node
        // that lists it for search.
        const named = (task: TaskKind) =>
          (capabilities.models ?? []).filter((model) => model.task === task).map((model) => model.name)
        const fits = (field: "model" | "engine", names: ReadonlyArray<string>) => {
          const wanted = field === "model" ? sql`input->>'model'` : sql`input->>'engine'`
          return names.length === 0 ? sql`${wanted} IS NULL` : sql`(${wanted} IS NULL OR ${wanted} IN ${sql.in(names)})`
        }
        const modelFits = sql`${fits("model", named("image"))} AND ${fits("engine", named("search"))}`
        // An image job that names a LoRA only goes to a node whose image model
        // can load one, and a train job only to a node with the memory free
        // to train.
        const loraFits = (capabilities.models ?? []).some((model) => model.task === "image" && model.lora === true)
        const trainFits = (capabilities.freeMemoryGb ?? 0) >= trainSettings.minFreeMemoryGb
        const taskFits = sql`(input->'lora' IS NULL OR ${loraFits}) AND (task <> 'train' OR ${trainFits})`
        const leaseFor = (task: string) => (task === "train" ? trainSettings.leaseDuration : settings.leaseDuration)

        // SKIP LOCKED lets several polls run at once without two of them
        // taking the same job. A canary made for the node goes first, and a
        // node never gets a re-run of a job it ran itself. A train job that
        // goes back to the node that had it last uses no attempt, since that
        // node carries on from its own checkpoints.
        const rows = yield* sql<{ id: JobId; input: unknown; task: string }>`
          UPDATE jobs
          SET status = 'leased',
              attempts = attempts + CASE WHEN task = 'train' AND previous_node = ${nodeId} THEN 0 ELSE 1 END,
              leased_by = ${nodeId},
              lease_token = ${leaseToken},
              leased_at = ${DateTime.toDate(now)},
              first_leased_at = COALESCE(first_leased_at, ${DateTime.toDate(now)}),
              lease_expires_at = CASE WHEN task = 'train'
                THEN ${DateTime.toDate(DateTime.addDuration(now, leaseFor("train")))}::timestamptz
                ELSE ${DateTime.toDate(DateTime.addDuration(now, leaseFor("other")))}::timestamptz END
          WHERE id = (
            SELECT id FROM jobs
            WHERE status = 'queued'
              AND task IN ${sql.in(capabilities.tasks)}
              AND (expires_at IS NULL OR expires_at > ${DateTime.toDate(now)})
              AND (allowed_nodes IS NULL OR allowed_nodes @> ${JSON.stringify([nodeId])}::jsonb)
              AND (excluded_nodes IS NULL OR NOT excluded_nodes @> ${JSON.stringify([nodeId])}::jsonb)
              AND ${modelFits}
              AND ${taskFits}
              AND ${onlyCanaries ? sql`purpose = 'canary'` : sql`TRUE`}
            ORDER BY purpose = 'canary' DESC, created_at, id
            LIMIT 1
            FOR UPDATE SKIP LOCKED
          )
          RETURNING id, input, task
        `
        const row = rows[0]
        if (row === undefined) {
          return Option.none<Assignment>()
        }
        const input = yield* Schema.decodeUnknownEffect(JobInput)(row.input)
        const files = yield* training.filesFor(row.id, input)
        const lease = leaseFor(row.task)
        return Option.some<Assignment>({
          jobId: row.id,
          leaseToken,
          input,
          leaseExpiresAt: DateTime.addDuration(now, lease),
          // Three heartbeats to a lease, and at least one every 20 seconds.
          heartbeatIntervalMs: Math.min(Math.floor(Duration.toMillis(lease) / 3), 20_000),
          ...(files.length === 0 ? {} : { files })
        })
      }, Effect.orDie)

      const heartbeat = Effect.fn("JobQueue.heartbeat")(function* (
        id: JobId,
        leaseToken: LeaseToken,
        progress?: ProgressReport
      ) {
        const settings = yield* QueueSettings
        const trainSettings = yield* TrainSettings
        const now = yield* DateTime.now
        const trainExpiry = DateTime.addDuration(now, trainSettings.leaseDuration)
        const otherExpiry = DateTime.addDuration(now, settings.leaseDuration)
        const report: ProgressRow | undefined =
          progress === undefined
            ? undefined
            : {
                step: Math.min(progress.step, progress.of),
                of: progress.of,
                secondsPerStep: progress.secondsPerStep ?? null,
                updatedAt: DateTime.toEpochMillis(now)
              }
        const rows = yield* sql<{ leased_by: NodeId; task: string }>`
          UPDATE jobs
          SET lease_expires_at = CASE WHEN task = 'train'
                THEN ${DateTime.toDate(trainExpiry)}::timestamptz ELSE ${DateTime.toDate(otherExpiry)}::timestamptz END,
              progress = ${report === undefined ? sql`progress` : sql`${JSON.stringify(report)}::jsonb`}
          WHERE id = ${id} AND status = 'leased' AND lease_token = ${leaseToken}
          RETURNING leased_by, task
        `.pipe(Effect.orDie)
        const row = rows[0]
        if (row === undefined) {
          return yield* new LeaseLost({ jobId: id })
        }
        const leaseExpiresAt = row.task === "train" ? trainExpiry : otherExpiry
        // A node that is busy with a job does not poll, so its heartbeats are
        // what keep it listed as online.
        yield* sql`UPDATE nodes SET last_seen_at = ${DateTime.toDate(now)} WHERE id = ${row.leased_by}`.pipe(
          Effect.orDie
        )
        return leaseExpiresAt
      })

      // Fail the leased job, if the lease is still the caller's. Refunds the
      // payer. Returns false when the lease was already gone.
      const failLeased = Effect.fnUntraced(function* (
        id: JobId,
        leaseToken: LeaseToken,
        code: JobErrorCode,
        message: string
      ) {
        const now = DateTime.toDate(yield* DateTime.now)
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<FailedRow>`
              UPDATE jobs
              SET status = 'failed',
                  error_code = ${code},
                  error_message = ${message},
                  completed_at = ${now},
                  lease_token = NULL,
                  lease_expires_at = NULL
              WHERE id = ${id} AND status = 'leased' AND lease_token = ${leaseToken}
              RETURNING id, account_id, price
            `
              yield* refund(rows)
              return rows.length > 0
            })
          )
          .pipe(Effect.orDie)
      })

      // What is wrong with an image result, if anything.
      const checkImage = Effect.fnUntraced(function* (
        input: JobInput,
        output: ImageOutput,
        bytes: Uint8Array | undefined
      ): Effect.fn.Return<string | undefined> {
        if (input.task !== "image") {
          return "The job is not an image job"
        }
        if (bytes === undefined) {
          return "The result has no image"
        }
        const settings = yield* ImageSettings
        if (bytes.length > settings.maxBytes) {
          return `The image is ${bytes.length} bytes, more than the ${settings.maxBytes} allowed`
        }
        const sha256 = yield* digest.digestHex(Digest.sha256, bytes)
        if (sha256 !== output.image.sha256) {
          return "The image's SHA-256 is not the one in the output"
        }
        if (bytes.length !== output.image.bytes) {
          return `The image is ${bytes.length} bytes, not the ${output.image.bytes} the output says`
        }
        const header = ImageHeader.read(bytes)
        if (header === undefined) {
          return "The image is not a PNG, JPEG or WebP file"
        }
        if (header.mime !== output.image.mime) {
          return `The image is ${header.mime}, not the ${output.image.mime} the output says`
        }
        if (header.width !== output.image.width || header.height !== output.image.height) {
          return `The image is ${header.width}x${header.height}, not the ${output.image.width}x${output.image.height} the output says`
        }
        if (header.width !== input.width || header.height !== input.height) {
          return `The image is ${header.width}x${header.height}, but ${input.width}x${input.height} was asked for`
        }
        if (input.seed !== undefined && output.seed !== input.seed) {
          return `The image was made with seed ${output.seed}, but the job asked for ${input.seed}`
        }
        if (input.model !== undefined && output.model !== input.model) {
          return `The image was made with ${output.model}, but the job asked for ${input.model}`
        }
        if (input.steps !== undefined && output.steps !== input.steps) {
          return `The image was made in ${output.steps} steps, but the job asked for ${input.steps}`
        }
        if (input.lora !== undefined) {
          if (output.lora === undefined) {
            return "The image was rendered without the LoRA the job named"
          }
          const loras = yield* sql<{ sha256: string }>`SELECT sha256 FROM loras WHERE id = ${input.lora.id}`.pipe(
            Effect.orDie
          )
          if (loras[0]?.sha256 !== output.lora.sha256) {
            return "The image was rendered with another LoRA than the one the job named"
          }
          if (input.lora.scale !== undefined && output.lora.scale !== input.lora.scale) {
            return `The LoRA was applied at ${output.lora.scale}, but the job asked for ${input.lora.scale}`
          }
        }
        if (ImageHeader.looksBlank(header, bytes.length)) {
          return "The image is blank"
        }
        return undefined
      })

      const complete = Effect.fn("JobQueue.complete")(
        function* (
          id: JobId,
          leaseToken: LeaseToken,
          output: JobOutput,
          signature: SignatureText,
          imageBytes: Uint8Array | undefined,
          renders: ReadonlyArray<Uint8Array> = []
        ) {
          const settings = yield* LedgerSettings
          const leased = yield* sql<{ leased_by: NodeId; price: number; input: unknown }>`
            SELECT leased_by, price, input FROM jobs
            WHERE id = ${id} AND status = 'leased' AND lease_token = ${leaseToken}
          `
          const holder = leased[0]
          if (holder === undefined) {
            return yield* new LeaseLost({ jobId: id })
          }
          const input = yield* Schema.decodeUnknownEffect(JobInput)(holder.input).pipe(Effect.orDie)

          // The result must be signed by the node that holds the lease.
          const outputHash = yield* Signing.hashOutput(output)
          const valid = yield* Signing.verify(holder.leased_by, signature, Signing.resultMessage(id, outputHash))
          if (!valid) {
            return yield* new InvalidSignature({ message: "The result is not signed by the node that holds the lease" })
          }

          // A result that does not answer the job fails it, and the payer
          // gets the credits back. A train job's LoRA file is read back from
          // where the node uploaded it and checked.
          let checked: CheckedImage | undefined
          let lora: { readonly output: TrainOutput; readonly checked: CheckedLora } | undefined
          let problem =
            output.task !== input.task
              ? `The job is ${input.task}, but the result is ${output.task}`
              : output.task === "image"
                ? yield* checkImage(input, output, imageBytes)
                : output.task === "search"
                  ? checkSearch(input, output)
                  : undefined
          if (problem === undefined && output.task === "train" && input.task === "train") {
            const result = yield* training.checkResult(id, input, output, renders)
            if (typeof result === "string") {
              problem = result
            } else {
              lora = { output, checked: result }
            }
          }
          if (problem !== undefined) {
            const failed = yield* failLeased(id, leaseToken, "invalid_output", problem)
            if (!failed) {
              return yield* new LeaseLost({ jobId: id })
            }
            return yield* new InvalidOutput({ jobId: id, message: problem })
          }
          // What the result is compared by when it is checked. An image that
          // cannot be decoded is not a picture, whatever its header says.
          const fingerprint = yield* fingerprintOf(output, imageBytes).pipe(Effect.result)
          if (fingerprint._tag === "Failure") {
            const failed = yield* failLeased(id, leaseToken, "invalid_output", fingerprint.failure.message)
            if (!failed) {
              return yield* new LeaseLost({ jobId: id })
            }
            return yield* new InvalidOutput({ jobId: id, message: fingerprint.failure.message })
          }
          if (output.task === "image" && imageBytes !== undefined) {
            checked = { output, bytes: imageBytes }
            yield* store.put(id, imageBytes, output.image.mime).pipe(Effect.orDie)
          }

          // The network keeps its fee, rounded down to a whole credit, and
          // the node gets the rest of what the payer was charged.
          const fee = Math.floor((holder.price * settings.feePercent) / 100)
          const earned = holder.price - fee
          const now = DateTime.toDate(yield* DateTime.now)

          return yield* sql.withTransaction(
            Effect.gen(function* () {
              // Only the first result for a lease gets past this update, so a
              // job is paid for once however many times its result arrives.
              const rows = yield* sql`
                UPDATE jobs
                SET status = 'done',
                    output = ${JSON.stringify(output)}::jsonb,
                    output_hash = ${outputHash},
                    signature = ${signature},
                    completed_by = leased_by,
                    completed_at = ${now},
                    completed_device = (SELECT capabilities->>'device' FROM nodes WHERE nodes.id = jobs.leased_by),
                    fee = ${fee},
                    fingerprint = ${JSON.stringify(fingerprint.success)}::jsonb,
                    verification = CASE WHEN purpose = 'client' THEN 'unchecked' ELSE 'pending' END,
                    lease_token = NULL,
                    lease_expires_at = NULL
                WHERE id = ${id} AND status = 'leased' AND lease_token = ${leaseToken}
                RETURNING id
              `
              if (rows.length === 0) {
                return yield* new LeaseLost({ jobId: id })
              }
              if (checked !== undefined) {
                const { image } = checked.output
                yield* sql`
                  INSERT INTO images (job_id, sha256, mime, width, height, bytes, stored_at)
                  VALUES (${id}, ${image.sha256}, ${image.mime}, ${image.width}, ${image.height}, ${image.bytes}, ${now})
                `
              }
              if (lora !== undefined && input.task === "train") {
                yield* training.saveLora(id, input, lora.output, lora.checked)
              }
              const nodeAccount = yield* accounts.ofNode(holder.leased_by)
              yield* ledger.append({ accountId: nodeAccount, kind: "earn", amount: earned, jobId: id })
              yield* ledger.append({ accountId: TREASURY_ACCOUNT_ID, kind: "fee", amount: fee, jobId: id })
              // A canary or a re-run is judged now, and a client job may be
              // picked to be run again. The node hears nothing of it here, so
              // a check looks like any other job.
              yield* verification.judge(id)
              return { earned }
            })
          )
        },
        Effect.catchTag("SqlError", Effect.die),
        Effect.provideService(Digest.Digest, digest),
        Effect.provideService(Signature.Signature, signer)
      )

      const fail = Effect.fn("JobQueue.fail")(function* (id: JobId, leaseToken: LeaseToken, reason: string) {
        const failed = yield* failLeased(id, leaseToken, "model_error", reason)
        if (!failed) {
          return yield* new LeaseLost({ jobId: id })
        }
      })

      const network = Effect.gen(function* () {
        const settings = yield* QueueSettings
        const imageSettings = yield* ImageSettings
        const since = DateTime.toDate(DateTime.subtractDuration(yield* DateTime.now, settings.onlineWindow))
        const nodes = yield* sql`
          SELECT n.id, n.capabilities, n.last_seen_at, n.standing,
            EXISTS (SELECT 1 FROM jobs j WHERE j.status = 'leased' AND j.leased_by = n.id) AS busy
          FROM nodes n
          WHERE n.last_seen_at > ${since}
          ORDER BY n.last_seen_at DESC
          LIMIT 500
        `.pipe(Effect.flatMap(decodeNodeRows))
        const queued = yield* sql<{ task: string; count: number }>`
          SELECT task, count(*)::int AS count FROM jobs WHERE status = 'queued' GROUP BY task
        `
        return {
          nodes: nodes.map((node) => ({
            nodeId: node.id,
            tasks: node.capabilities.tasks.filter(isTaskKind),
            models: node.capabilities.models ?? [],
            device: node.capabilities.device ?? null,
            lastSeenAt: node.last_seen_at,
            busy: node.busy,
            standing: node.standing
          })),
          queued: TaskKind.literals.map((task) => ({
            task,
            count: queued.find((row) => row.task === task)?.count ?? 0
          })),
          imageSizes: imageSettings.sizes
        }
      }).pipe(Effect.orDie, Effect.withSpan("JobQueue.network"))

      const sweep = Effect.gen(function* () {
        const settings = yield* QueueSettings
        const trainSettings = yield* TrainSettings
        const now = DateTime.toDate(yield* DateTime.now)
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const leases = yield* sql<FailedRow & { status: JobStatus }>`
              UPDATE jobs
              SET status = CASE WHEN attempts >= ${settings.maxAttempts} THEN 'failed' ELSE 'queued' END,
                  error_code = CASE WHEN attempts >= ${settings.maxAttempts} THEN 'attempts_exhausted' END,
                  error_message = CASE WHEN attempts >= ${settings.maxAttempts}
                    THEN 'Every node that took the job stopped answering' END,
                  completed_at = CASE WHEN attempts >= ${settings.maxAttempts} THEN ${now}::timestamptz END,
                  previous_node = leased_by,
                  leased_by = NULL,
                  lease_token = NULL,
                  leased_at = NULL,
                  lease_expires_at = NULL
              WHERE status = 'leased' AND lease_expires_at < ${now}
              RETURNING id, status, account_id, price
            `
            // A job that is out of attempts will never be delivered, so the
            // payer gets the held credits back.
            const failed = leases.filter((row) => row.status === "failed")
            yield* refund(failed)

            // A job nobody took before its expiry is not wanted any more.
            const expired = yield* sql<FailedRow>`
              UPDATE jobs
              SET status = 'failed',
                  error_code = 'expired',
                  error_message = 'No node took the job before it expired',
                  completed_at = ${now}
              WHERE status = 'queued' AND expires_at <= ${now}
              RETURNING id, account_id, price
            `
            yield* refund(expired)

            // A train job that has run far longer than its steps should take,
            // counted from when a node first took it, is stuck.
            const timedOut = yield* sql<FailedRow>`
              UPDATE jobs
              SET status = 'failed',
                  error_code = 'timed_out',
                  error_message = 'Training took far longer than its steps should',
                  completed_at = ${now},
                  lease_token = NULL,
                  lease_expires_at = NULL
              WHERE task = 'train' AND status IN ('queued', 'leased') AND first_leased_at IS NOT NULL
                AND first_leased_at + (input->>'steps')::float8
                  * ${trainSettings.secondsPerStep * trainSettings.timeFactor} * interval '1 second' < ${now}
              RETURNING id, account_id, price
            `
            yield* refund(timedOut)
            return {
              requeued: leases.length - failed.length,
              failed: failed.length,
              expired: expired.length,
              timedOut: timedOut.length
            }
          })
        )
      }).pipe(Effect.orDie, Effect.withSpan("JobQueue.sweep"))

      const purgeImages = Effect.gen(function* () {
        const settings = yield* ImageSettings
        const before = DateTime.toDate(DateTime.subtractDuration(yield* DateTime.now, settings.retention))
        const rows = yield* sql<{ job_id: JobId }>`
          SELECT job_id FROM images WHERE deleted_at IS NULL AND stored_at < ${before} ORDER BY stored_at LIMIT 100
        `
        let purged = 0
        for (const { job_id } of rows) {
          // An image that cannot be deleted now is tried again next time.
          const removed = yield* store.remove(job_id).pipe(
            Effect.as(true),
            Effect.catch((error) => Effect.logWarning(`${error.message} (job ${job_id})`).pipe(Effect.as(false)))
          )
          if (removed) {
            yield* sql`UPDATE images SET deleted_at = ${DateTime.toDate(yield* DateTime.now)} WHERE job_id = ${job_id}`
            purged += 1
          }
        }
        return purged
      }).pipe(Effect.orDie, Effect.withSpan("JobQueue.purgeImages"))

      return JobQueue.of({
        submit,
        get,
        cancel,
        image,
        held,
        seen,
        lease,
        heartbeat,
        complete,
        fail,
        network,
        sweep,
        purgeImages
      })
    })
  )
}
