import {
  type AccountId,
  type Assignment,
  type Capabilities,
  InsufficientCredits,
  Job,
  JobId,
  JobInput,
  JobNotFound,
  JobOutput,
  JobStatus,
  type LeaseToken,
  LeaseLost,
  NodeId,
  type ResultResponse,
  Sha256Hex,
  SignatureText,
  Signing,
  InvalidSignature
} from "@impossible-mesh/protocol"
import { Context, DateTime, Duration, Effect, Layer, Option, Schema } from "effect"
import { Digest, SecureRandom, Signature } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import { SqlClient } from "effect/sql"
import { Accounts } from "./Accounts.ts"
import { Ledger } from "./Ledger.ts"
import { TREASURY_ACCOUNT_ID } from "./Migrations.ts"
import { LedgerSettings, QueueSettings } from "./Settings.ts"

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
  completed_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  price: Schema.Int,
  fee: Schema.NullOr(Schema.Int)
})

const decodeJobRow = Schema.decodeUnknownEffect(JobRow)

const toJob = (row: typeof JobRow.Type): Job => ({
  id: row.id,
  status: row.status,
  input: row.input,
  attempts: row.attempts,
  createdAt: row.created_at,
  price: row.price,
  // A job that fails is refunded in the same step that fails it.
  refunded: row.status === "failed" && row.price > 0,
  output: row.output,
  receipt:
    row.status === "done" && row.completed_by && row.output_hash && row.signature && row.leased_at && row.completed_at
      ? {
          nodeId: row.completed_by,
          outputHash: row.output_hash,
          signature: row.signature,
          startedAt: row.leased_at,
          completedAt: row.completed_at,
          charged: row.price,
          paidToNode: row.price - (row.fee ?? 0),
          fee: row.fee ?? 0
        }
      : null
})

// The job queue and its leases, kept in Postgres, and the credits that move
// with each job.
//
// A job is leased to one node at a time. The node keeps the lease alive with
// heartbeats. If the heartbeats stop, the lease runs out and `requeueExpired`
// puts the job back in the queue, or fails it once it has used up its
// attempts.
//
// The job's price is held from the payer when the job is submitted. When a
// node delivers, the held credits are split between the node and the network's
// fee. When the job fails, they go back to the payer. Each of those happens in
// one transaction with the job's change of status, so credits can neither
// vanish nor be paid twice.
export class JobQueue extends Context.Service<
  JobQueue,
  {
    submit(accountId: AccountId, input: JobInput): Effect.Effect<Job, InsufficientCredits>
    get(accountId: AccountId, id: JobId): Effect.Effect<Job, JobNotFound>
    // The credits held for the account's jobs that are still queued or running.
    held(accountId: AccountId): Effect.Effect<number>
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
    ): Effect.Effect<ResultResponse, LeaseLost | InvalidSignature>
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
      const accounts = yield* Accounts
      const ledger = yield* Ledger

      const submit = Effect.fn("JobQueue.submit")(
        function* (accountId: AccountId, input: JobInput) {
          const settings = yield* LedgerSettings
          const price = settings.prices[input.task]
          const id = (yield* random.uuidV4()) as JobId
          const now = yield* DateTime.now

          return yield* sql.withTransaction(
            Effect.gen(function* () {
              // Two submissions at once must not both spend the same credits,
              // so the balance is read and spent while holding the account.
              yield* ledger.lock(accountId)
              const balance = yield* ledger.balance(accountId)
              if (balance < price) {
                return yield* new InsufficientCredits({
                  message: `This job costs ${price} credits and the account has ${balance}`,
                  price,
                  balance
                })
              }
              const rows = yield* sql`
                INSERT INTO jobs (id, account_id, task, input, status, created_at, price)
                VALUES (
                  ${id}, ${accountId}, ${input.task}, ${JSON.stringify(input)}::jsonb, 'queued',
                  ${DateTime.toDate(now)}, ${price}
                )
                RETURNING *
              `
              yield* ledger.append({ accountId, kind: "hold", amount: -price, jobId: id })
              return toJob(yield* decodeJobRow(rows[0]))
            })
          )
        },
        Effect.catchTags({ SqlError: Effect.die, SchemaError: Effect.die })
      )

      const get = Effect.fn("JobQueue.get")(function* (accountId: AccountId, id: JobId) {
        const rows = yield* sql`SELECT * FROM jobs WHERE id = ${id} AND account_id = ${accountId}`.pipe(Effect.orDie)
        if (rows.length === 0) {
          return yield* new JobNotFound({ id })
        }
        return toJob(yield* decodeJobRow(rows[0]).pipe(Effect.orDie))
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
          const settings = yield* LedgerSettings
          const leased = yield* sql<{ leased_by: NodeId; price: number }>`
            SELECT leased_by, price FROM jobs
            WHERE id = ${id} AND status = 'leased' AND lease_token = ${leaseToken}
          `
          const holder = leased[0]
          if (holder === undefined) {
            return yield* new LeaseLost({ jobId: id })
          }

          // The result must be signed by the node that holds the lease.
          const outputHash = yield* Signing.hashOutput(output)
          const valid = yield* Signing.verify(holder.leased_by, signature, Signing.resultMessage(id, outputHash))
          if (!valid) {
            return yield* new InvalidSignature({ message: "The result is not signed by the node that holds the lease" })
          }

          // The network keeps its fee, rounded down to a whole credit, and
          // the node gets the rest of what the payer was charged.
          const fee = Math.floor((holder.price * settings.feePercent) / 100)
          const earned = holder.price - fee
          const now = yield* DateTime.now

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
                    completed_at = ${DateTime.toDate(now)},
                    fee = ${fee},
                    lease_token = NULL,
                    lease_expires_at = NULL
                WHERE id = ${id} AND status = 'leased' AND lease_token = ${leaseToken}
                RETURNING id
              `
              if (rows.length === 0) {
                return yield* new LeaseLost({ jobId: id })
              }
              const nodeAccount = yield* accounts.ofNode(holder.leased_by)
              yield* ledger.append({ accountId: nodeAccount, kind: "earn", amount: earned, jobId: id })
              yield* ledger.append({ accountId: TREASURY_ACCOUNT_ID, kind: "fee", amount: fee, jobId: id })
              return { earned }
            })
          )
        },
        Effect.catchTag("SqlError", Effect.die),
        Effect.provideService(Digest.Digest, digest),
        Effect.provideService(Signature.Signature, signer)
      )

      const requeueExpired = Effect.gen(function* () {
        const settings = yield* QueueSettings
        const now = DateTime.toDate(yield* DateTime.now)
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ id: JobId; status: JobStatus; account_id: AccountId; price: number }>`
              UPDATE jobs
              SET status = CASE WHEN attempts >= ${settings.maxAttempts} THEN 'failed' ELSE 'queued' END,
                  completed_at = CASE WHEN attempts >= ${settings.maxAttempts} THEN ${now}::timestamptz END,
                  leased_by = NULL,
                  lease_token = NULL,
                  leased_at = NULL,
                  lease_expires_at = NULL
              WHERE status = 'leased' AND lease_expires_at < ${now}
              RETURNING id, status, account_id, price
            `
            // A job that is out of attempts will never be delivered, so the
            // payer gets the held credits back.
            const failed = rows.filter((row) => row.status === "failed")
            for (const job of failed) {
              yield* ledger.append({ accountId: job.account_id, kind: "refund", amount: job.price, jobId: job.id })
            }
            return { requeued: rows.length - failed.length, failed: failed.length }
          })
        )
      }).pipe(Effect.orDie, Effect.withSpan("JobQueue.requeueExpired"))

      return JobQueue.of({
        submit,
        get,
        held,
        seen,
        lease,
        heartbeat,
        complete,
        requeueExpired
      })
    })
  )
}
