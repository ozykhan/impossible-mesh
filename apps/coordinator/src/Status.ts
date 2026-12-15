import {
  type JobCounts,
  JobErrorCode,
  JobId,
  JobPurpose,
  type JobsInHour,
  JobStatus,
  type MeshStatus,
  ModelInfo,
  NodeId,
  NodeStanding,
  type RecentJob,
  type StatusNode,
  TaskKind,
  Verification as VerificationStatus
} from "@impossible-mesh/protocol"
import { Config, Context, DateTime, Duration, Effect, Layer, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { ProgressRow, progressOf } from "./JobQueue.ts"
import { LedgerSettings, QueueSettings } from "./Settings.ts"
import { Verification } from "./Verification.ts"

const NodeRow = Schema.Struct({
  id: NodeId,
  capabilities: Schema.Struct({
    tasks: Schema.Array(Schema.String),
    models: Schema.optional(Schema.Array(ModelInfo)),
    device: Schema.optional(Schema.String)
  }),
  standing: NodeStanding,
  strikes: Schema.Int,
  first_seen_at: Schema.DateTimeUtcFromDate,
  last_seen_at: Schema.DateTimeUtcFromDate,
  busy: Schema.Boolean,
  jobs_done: Schema.Int,
  passed: Schema.Int,
  failed: Schema.Int,
  disputed: Schema.Int,
  balance: Schema.FiniteFromString
})

const CountsRow = Schema.Struct({
  task: TaskKind,
  purpose: JobPurpose,
  queued: Schema.Int,
  running: Schema.Int,
  done: Schema.Int,
  failed: Schema.Int,
  done_last_day: Schema.Int,
  failed_last_day: Schema.Int
})

const HourRow = Schema.Struct({
  hour: Schema.DateTimeUtcFromDate,
  task: TaskKind,
  done: Schema.Int,
  failed: Schema.Int
})

const RecentJobRow = Schema.Struct({
  id: JobId,
  task: TaskKind,
  purpose: JobPurpose,
  status: JobStatus,
  verification: VerificationStatus,
  node_id: Schema.NullOr(NodeId),
  device: Schema.NullOr(Schema.String),
  price: Schema.Int,
  created_at: Schema.DateTimeUtcFromDate,
  leased_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  completed_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  error_code: Schema.NullOr(JobErrorCode),
  progress: Schema.NullOr(ProgressRow)
})

const decodeNodes = Schema.decodeUnknownEffect(Schema.Array(NodeRow))
const decodeCounts = Schema.decodeUnknownEffect(Schema.Array(CountsRow))
const decodeHours = Schema.decodeUnknownEffect(Schema.Array(HourRow))
const decodeRecentJobs = Schema.decodeUnknownEffect(Schema.Array(RecentJobRow))
const isTaskKind = Schema.is(TaskKind)

// How much the dashboard lists.
const nodesShown = 200
const jobsShown = 25
const checksShown = 20
const hoursShown = 24

const hourMillis = Duration.toMillis(Duration.hours(1))

// The network at a glance, for the status dashboard: its nodes, its jobs, its
// credits and its checks. It is open to anyone, so it leaves out what a job
// asked for and returned, and who asked.
export class Status extends Context.Service<Status, { readonly report: Effect.Effect<MeshStatus> }>()(
  "@impossible-mesh/coordinator/Status"
) {
  // Every viewer polls the report, so it is worked out at most once in
  // `cacheFor` and shared.
  static readonly make = (cacheFor: Duration.Duration) =>
    Layer.effect(
      Status,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const verification = yield* Verification
        const version = yield* Config.option(Config.NonEmptyString("RAILWAY_GIT_COMMIT_SHA"))

        const nodes = Effect.fnUntraced(function* (onlineSince: Date) {
          // One pass over each table, rather than one per node.
          const rows = yield* sql`
            WITH shown AS (
              SELECT * FROM nodes ORDER BY last_seen_at DESC, id LIMIT ${nodesShown}
            )
            SELECT n.id, n.capabilities, n.standing, n.strikes, n.first_seen_at, n.last_seen_at,
              (busy.node_id IS NOT NULL) AS busy,
              COALESCE(done.jobs_done, 0) AS jobs_done,
              COALESCE(checked.passed, 0) AS passed,
              COALESCE(checked.failed, 0) AS failed,
              COALESCE(checked.disputed, 0) AS disputed,
              COALESCE(earned.balance, '0') AS balance
            FROM shown n
            LEFT JOIN (
              SELECT DISTINCT leased_by AS node_id FROM jobs WHERE status = 'leased'
            ) busy ON busy.node_id = n.id
            LEFT JOIN (
              SELECT completed_by AS node_id, count(*)::int AS jobs_done FROM jobs
              WHERE status = 'done' AND completed_by IN (SELECT id FROM shown)
              GROUP BY completed_by
            ) done ON done.node_id = n.id
            LEFT JOIN (
              SELECT node_id,
                count(*) FILTER (WHERE outcome = 'passed')::int AS passed,
                count(*) FILTER (WHERE outcome = 'failed')::int AS failed,
                count(*) FILTER (WHERE outcome = 'disputed')::int AS disputed
              FROM checks WHERE node_id IN (SELECT id FROM shown)
              GROUP BY node_id
            ) checked ON checked.node_id = n.id
            LEFT JOIN (
              SELECT a.node_id, SUM(e.amount)::text AS balance
              FROM accounts a JOIN ledger_entries e ON e.account_id = a.id
              WHERE a.node_id IN (SELECT id FROM shown)
              GROUP BY a.node_id
            ) earned ON earned.node_id = n.id
            ORDER BY n.last_seen_at DESC, n.id
          `
          return (yield* decodeNodes(rows)).map((row): StatusNode => ({
            nodeId: row.id,
            device: row.capabilities.device ?? null,
            tasks: row.capabilities.tasks.filter(isTaskKind),
            models: row.capabilities.models ?? [],
            standing: row.standing,
            strikes: row.strikes,
            online: row.last_seen_at.epochMilliseconds > onlineSince.getTime(),
            busy: row.busy,
            jobsDone: row.jobs_done,
            passed: row.passed,
            failed: row.failed,
            disputed: row.disputed,
            balance: row.balance,
            firstSeenAt: row.first_seen_at,
            lastSeenAt: row.last_seen_at
          }))
        })

        const counts = Effect.fnUntraced(function* (dayAgo: Date) {
          const rows = yield* sql`
            SELECT task, purpose,
              count(*) FILTER (WHERE status = 'queued')::int AS queued,
              count(*) FILTER (WHERE status = 'leased')::int AS running,
              count(*) FILTER (WHERE status = 'done')::int AS done,
              count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(*) FILTER (WHERE status = 'done' AND completed_at > ${dayAgo})::int AS done_last_day,
              count(*) FILTER (WHERE status = 'failed' AND completed_at > ${dayAgo})::int AS failed_last_day
            FROM jobs
            GROUP BY task, purpose
            ORDER BY task, purpose
          `
          return (yield* decodeCounts(rows)).map((row): JobCounts => ({
            task: row.task,
            purpose: row.purpose,
            queued: row.queued,
            running: row.running,
            done: row.done,
            failed: row.failed,
            doneLastDay: row.done_last_day,
            failedLastDay: row.failed_last_day
          }))
        })

        // Every hour of the last day, the empty ones too, so the chart has
        // no gaps to fill.
        const hourly = Effect.fnUntraced(function* (now: DateTime.Utc) {
          const thisHour = Math.floor(now.epochMilliseconds / hourMillis) * hourMillis
          const first = thisHour - (hoursShown - 1) * hourMillis
          const rows = yield* decodeHours(
            yield* sql`
              SELECT date_trunc('hour', completed_at, 'UTC') AS hour, task,
                count(*) FILTER (WHERE status = 'done')::int AS done,
                count(*) FILTER (WHERE status = 'failed')::int AS failed
              FROM jobs
              WHERE status IN ('done', 'failed') AND completed_at >= ${new Date(first)}
              GROUP BY 1, 2
            `
          )
          return Array.from({ length: hoursShown }, (_, index): JobsInHour => {
            const start = first + index * hourMillis
            const inHour = rows.filter((row) => row.hour.epochMilliseconds === start)
            const done = (task: TaskKind) => inHour.find((row) => row.task === task)?.done ?? 0
            return {
              hour: DateTime.makeUnsafe(start),
              done: { echo: done("echo"), image: done("image"), search: done("search"), train: done("train") },
              failed: inHour.reduce((sum, row) => sum + row.failed, 0)
            }
          })
        })

        const recentJobs = Effect.gen(function* () {
          const rows = yield* sql`
            SELECT id, task, purpose, status, verification, COALESCE(completed_by, leased_by) AS node_id,
              completed_device AS device, price, created_at, leased_at, completed_at, error_code, progress
            FROM jobs
            ORDER BY created_at DESC, id DESC
            LIMIT ${jobsShown}
          `
          return (yield* decodeRecentJobs(rows)).map((row): RecentJob => ({
            jobId: row.id,
            task: row.task,
            purpose: row.purpose,
            status: row.status,
            verification: row.verification,
            nodeId: row.node_id,
            device: row.device,
            price: row.price,
            createdAt: row.created_at,
            // A job that went back in the queue keeps no start.
            startedAt: row.leased_at,
            completedAt: row.completed_at,
            error: row.error_code,
            progress: progressOf(row.progress)
          }))
        })

        const credits = Effect.gen(function* () {
          const byKind = yield* sql<{ kind: string; total: string }>`
            SELECT kind, SUM(amount)::text AS total FROM ledger_entries GROUP BY kind
          `
          const byAccount = yield* sql<{ kind: string; balance: string; accounts: number }>`
            SELECT a.kind, COALESCE(SUM(e.amount), 0)::text AS balance, count(DISTINCT a.id)::int AS accounts
            FROM accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
            GROUP BY a.kind
          `
          const held = yield* sql<{ held: number }>`
            SELECT COALESCE(SUM(price), 0)::int AS held FROM jobs WHERE status IN ('queued', 'leased')
          `
          const total = (kind: string) => Number(byKind.find((row) => row.kind === kind)?.total ?? 0)
          const account = (kind: string) => byAccount.find((row) => row.kind === kind)
          return {
            issued: total("faucet"),
            granted: total("grant"),
            held: held[0]?.held ?? 0,
            paidToNodes: total("earn"),
            fees: total("fee"),
            refunded: total("refund"),
            slashed: -total("slash"),
            userBalances: Number(account("user")?.balance ?? 0),
            users: account("user")?.accounts ?? 0,
            clientBalances: Number(account("client")?.balance ?? 0),
            clients: account("client")?.accounts ?? 0,
            nodeBalances: Number(account("node")?.balance ?? 0),
            treasury: Number(account("treasury")?.balance ?? 0)
          }
        })

        const checksLastDay = Effect.fnUntraced(function* (dayAgo: Date) {
          const rows = yield* sql<{ outcome: string; count: number }>`
            SELECT outcome, count(*)::int AS count FROM checks WHERE created_at > ${dayAgo} GROUP BY outcome
          `
          const count = (outcome: string) => rows.find((row) => row.outcome === outcome)?.count ?? 0
          return { passed: count("passed"), failed: count("failed"), disputed: count("disputed") }
        })

        const report = Effect.gen(function* () {
          const queueSettings = yield* QueueSettings
          const ledgerSettings = yield* LedgerSettings
          const now = yield* DateTime.now
          const dayAgo = DateTime.toDate(DateTime.subtractDuration(now, Duration.hours(24)))
          const onlineSince = DateTime.toDate(DateTime.subtractDuration(now, queueSettings.onlineWindow))
          const [nodeList, jobCounts, hours, recent, creditSummary, lastDay, checks] = yield* Effect.all([
            nodes(onlineSince),
            counts(dayAgo),
            hourly(now),
            recentJobs,
            credits,
            checksLastDay(dayAgo),
            verification.checks(Option.none())
          ])
          return {
            generatedAt: now,
            version: Option.getOrNull(version),
            nodes: nodeList,
            jobs: { counts: jobCounts, hourly: hours, recent },
            credits: creditSummary,
            checks: { lastDay, recent: checks.slice(0, checksShown) },
            prices: {
              tasks: TaskKind.literals.map((task) => ({
                task,
                price: ledgerSettings.prices[task],
                per: task === "train" ? ("step" as const) : ("job" as const)
              })),
              loraImagePrice: ledgerSettings.loraImagePrice,
              feePercent: ledgerSettings.feePercent,
              starterCredits: ledgerSettings.starterCredits
            }
          } satisfies MeshStatus
        }).pipe(Effect.orDie, Effect.withSpan("Status.report"))

        return Status.of({
          report: Duration.isZero(cacheFor) ? report : yield* Effect.cachedWithTTL(report, cacheFor)
        })
      })
    )

  static readonly layer = Status.make(Duration.seconds(2))
}
