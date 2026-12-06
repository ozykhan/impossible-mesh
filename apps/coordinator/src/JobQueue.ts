import {
  type AccountId,
  type Assignment,
  type Capabilities,
  Job,
  JobId,
  JobInput,
  JobNotFound,
  JobOutput,
  JobStatus,
  type LeaseToken,
  LeaseLost,
  type NewAccount,
  NodeId,
  Sha256Hex,
  SignatureText,
  Signing,
  InvalidSignature
} from "@impossible-mesh/protocol"
import { Context, DateTime, Duration, Effect, Layer, Option, Schema } from "effect"
import { Digest, SecureRandom, Signature } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import { SqlClient } from "effect/sql"
import { QueueSettings } from "./Settings.ts"

const JobRow = Schema.Struct({
  id: JobId,
  status: JobStatus,
  input: JobInput,
  attempts: Schema.Int,
  created_at: Schema.DateTimeUtcFromDate,
  leased_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  output: Schema.NullOr(JobOutput),
  output_hash: Schema.NullOr(Sha256Hex),
  signature: Schema.NullOr(SignatureText),
  completed_by: Schema.NullOr(NodeId),
  completed_at: Schema.NullOr(Schema.DateTimeUtcFromDate)
})

const decodeJobRow = Schema.decodeUnknownEffect(JobRow)

const toJob = (row: typeof JobRow.Type): Job => ({
  id: row.id,
  status: row.status,
  input: row.input,
  attempts: row.attempts,
  createdAt: row.created_at,
  output: row.output,
  receipt:
    row.status === "done" && row.completed_by && row.output_hash && row.signature && row.leased_at && row.completed_at
      ? {
          nodeId: row.completed_by,
          outputHash: row.output_hash,
          signature: row.signature,
          startedAt: row.leased_at,
          completedAt: row.completed_at
        }
      : null
})

const encoder = new TextEncoder()

// Accounts, the job queue and its leases, all kept in Postgres.
//
// A job is leased to one node at a time. The node keeps the lease alive with
// heartbeats. If the heartbeats stop, the lease runs out and `requeueExpired`
// puts the job back in the queue, or fails it once it has used up its
// attempts.
export class JobQueue extends Context.Service<
  JobQueue,
  {
    readonly createAccount: Effect.Effect<NewAccount>
    authenticate(apiKey: string): Effect.Effect<Option.Option<AccountId>>
    submit(accountId: AccountId, input: JobInput): Effect.Effect<Job>
    get(accountId: AccountId, id: JobId): Effect.Effect<Job, JobNotFound>
    // Record that a node is alive and what it can run.
    seen(nodeId: NodeId, capabilities: Capabilities): Effect.Effect<void>
    // Lease the oldest queued job the node can run, if there is one.
    lease(nodeId: NodeId, capabilities: Capabilities): Effect.Effect<Option.Option<Assignment>>
    heartbeat(id: JobId, leaseToken: LeaseToken): Effect.Effect<DateTime.Utc, LeaseLost>
    complete(
      id: JobId,
      leaseToken: LeaseToken,
      output: JobOutput,
      signature: SignatureText
    ): Effect.Effect<void, LeaseLost | InvalidSignature>
    readonly requeueExpired: Effect.Effect<{ readonly requeued: number; readonly failed: number }>
  }
>()("@impossible-mesh/coordinator/JobQueue") {
  static readonly layer = Layer.effect(
    JobQueue,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const random = yield* SecureRandom.SecureRandom
      const digest = yield* Digest.Digest
      const signer = yield* Signature.Signature

      const hashApiKey = (apiKey: string) => digest.digestHex(Digest.sha256, encoder.encode(apiKey))

      const createAccount = Effect.gen(function* () {
        const accountId = (yield* random.uuidV4()) as AccountId
        const apiKey = `im_${Base64Url.encode(yield* random.randomBytes(32))}`
        const now = yield* DateTime.now
        yield* sql`
          INSERT INTO accounts (id, api_key_hash, created_at)
          VALUES (${accountId}, ${yield* hashApiKey(apiKey)}, ${DateTime.toDate(now)})
        `
        return { accountId, apiKey }
      }).pipe(Effect.orDie, Effect.withSpan("JobQueue.createAccount"))

      const authenticate = Effect.fn("JobQueue.authenticate")(function* (apiKey: string) {
        const rows = yield* sql<{ id: AccountId }>`
          SELECT id FROM accounts WHERE api_key_hash = ${yield* hashApiKey(apiKey)}
        `
        return Option.fromUndefinedOr(rows[0]?.id)
      }, Effect.orDie)

      const submit = Effect.fn("JobQueue.submit")(function* (accountId: AccountId, input: JobInput) {
        const id = (yield* random.uuidV4()) as JobId
        const now = yield* DateTime.now
        const rows = yield* sql`
          INSERT INTO jobs (id, account_id, task, input, status, created_at)
          VALUES (${id}, ${accountId}, ${input.task}, ${JSON.stringify(input)}::jsonb, 'queued', ${DateTime.toDate(now)})
          RETURNING *
        `
        return toJob(yield* decodeJobRow(rows[0]))
      }, Effect.orDie)

      const get = Effect.fn("JobQueue.get")(function* (accountId: AccountId, id: JobId) {
        const rows = yield* sql`SELECT * FROM jobs WHERE id = ${id} AND account_id = ${accountId}`.pipe(Effect.orDie)
        if (rows.length === 0) {
          return yield* new JobNotFound({ id })
        }
        return toJob(yield* decodeJobRow(rows[0]).pipe(Effect.orDie))
      })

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
        const now = yield* DateTime.now
        const leaseExpiresAt = DateTime.addDuration(now, settings.leaseDuration)
        const leaseToken = Base64Url.encode(yield* random.randomBytes(32)) as LeaseToken

        // SKIP LOCKED lets several polls run at once without two of them
        // taking the same job.
        const rows = yield* sql<{ id: JobId; input: unknown }>`
          UPDATE jobs
          SET status = 'leased',
              attempts = attempts + 1,
              leased_by = ${nodeId},
              lease_token = ${leaseToken},
              leased_at = ${DateTime.toDate(now)},
              lease_expires_at = ${DateTime.toDate(leaseExpiresAt)}
          WHERE id = (
            SELECT id FROM jobs
            WHERE status = 'queued' AND task IN ${sql.in(capabilities.tasks)}
            ORDER BY created_at, id
            LIMIT 1
            FOR UPDATE SKIP LOCKED
          )
          RETURNING id, input
        `
        const row = rows[0]
        if (row === undefined) {
          return Option.none<Assignment>()
        }
        const input = yield* Schema.decodeUnknownEffect(JobInput)(row.input)
        return Option.some<Assignment>({
          jobId: row.id,
          leaseToken,
          input,
          leaseExpiresAt,
          heartbeatIntervalMs: Math.floor(Duration.toMillis(settings.leaseDuration) / 3)
        })
      }, Effect.orDie)

      const heartbeat = Effect.fn("JobQueue.heartbeat")(function* (id: JobId, leaseToken: LeaseToken) {
        const settings = yield* QueueSettings
        const leaseExpiresAt = DateTime.addDuration(yield* DateTime.now, settings.leaseDuration)
        const rows = yield* sql`
          UPDATE jobs SET lease_expires_at = ${DateTime.toDate(leaseExpiresAt)}
          WHERE id = ${id} AND status = 'leased' AND lease_token = ${leaseToken}
          RETURNING id
        `.pipe(Effect.orDie)
        if (rows.length === 0) {
          return yield* new LeaseLost({ jobId: id })
        }
        return leaseExpiresAt
      })

      const complete = Effect.fn("JobQueue.complete")(
        function* (id: JobId, leaseToken: LeaseToken, output: JobOutput, signature: SignatureText) {
          const held = yield* sql<{ leased_by: NodeId }>`
          SELECT leased_by FROM jobs
          WHERE id = ${id} AND status = 'leased' AND lease_token = ${leaseToken}
        `.pipe(Effect.orDie)
          const holder = held[0]
          if (holder === undefined) {
            return yield* new LeaseLost({ jobId: id })
          }

          // The result must be signed by the node that holds the lease.
          const outputHash = yield* Signing.hashOutput(output)
          const valid = yield* Signing.verify(holder.leased_by, signature, Signing.resultMessage(id, outputHash))
          if (!valid) {
            return yield* new InvalidSignature({ message: "The result is not signed by the node that holds the lease" })
          }

          const now = yield* DateTime.now
          const rows = yield* sql`
          UPDATE jobs
          SET status = 'done',
              output = ${JSON.stringify(output)}::jsonb,
              output_hash = ${outputHash},
              signature = ${signature},
              completed_by = leased_by,
              completed_at = ${DateTime.toDate(now)},
              lease_token = NULL,
              lease_expires_at = NULL
          WHERE id = ${id} AND status = 'leased' AND lease_token = ${leaseToken}
          RETURNING id
        `.pipe(Effect.orDie)
          if (rows.length === 0) {
            return yield* new LeaseLost({ jobId: id })
          }
        },
        Effect.provideService(Digest.Digest, digest),
        Effect.provideService(Signature.Signature, signer)
      )

      const requeueExpired = Effect.gen(function* () {
        const settings = yield* QueueSettings
        const now = DateTime.toDate(yield* DateTime.now)
        const rows = yield* sql<{ status: JobStatus }>`
          UPDATE jobs
          SET status = CASE WHEN attempts >= ${settings.maxAttempts} THEN 'failed' ELSE 'queued' END,
              completed_at = CASE WHEN attempts >= ${settings.maxAttempts} THEN ${now}::timestamptz END,
              leased_by = NULL,
              lease_token = NULL,
              leased_at = NULL,
              lease_expires_at = NULL
          WHERE status = 'leased' AND lease_expires_at < ${now}
          RETURNING status
        `
        const failed = rows.filter((row) => row.status === "failed").length
        return { requeued: rows.length - failed, failed }
      }).pipe(Effect.orDie, Effect.withSpan("JobQueue.requeueExpired"))

      return JobQueue.of({
        createAccount,
        authenticate,
        submit,
        get,
        seen,
        lease,
        heartbeat,
        complete,
        requeueExpired
      })
    })
  )
}
