import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Check, NodeStanding } from "./Checks.ts"
import { Credits } from "./Credits.ts"
import { JobId, NodeId } from "./Ids.ts"
import { JobErrorCode, JobProgress, JobStatus, Verification } from "./Job.ts"
import { Prices } from "./System.ts"
import { ModelInfo, TaskKind } from "./Task.ts"

// Who a job is for:
//   client  an account submitted it and pays for it
//   canary  the network checking a node with a job whose answer it knows
//   rerun   the network running a client job again to check its result
export const JobPurpose = Schema.Literals(["client", "canary", "rerun"])
export type JobPurpose = typeof JobPurpose.Type

// A node the coordinator knows, online or not.
export const StatusNode = Schema.Struct({
  nodeId: NodeId,
  device: Schema.NullOr(Schema.String),
  tasks: Schema.Array(TaskKind),
  models: Schema.Array(ModelInfo),
  standing: NodeStanding,
  strikes: Schema.Int,
  // It polled for work or sent a heartbeat in the last minute.
  online: Schema.Boolean,
  // It holds a job now.
  busy: Schema.Boolean,
  jobsDone: Schema.Int,
  passed: Schema.Int,
  failed: Schema.Int,
  disputed: Schema.Int,
  // What the node's account holds. Below zero when slashes took more than it
  // had earned.
  balance: Schema.Int,
  firstSeenAt: Schema.DateTimeUtc,
  lastSeenAt: Schema.DateTimeUtc
})
export type StatusNode = typeof StatusNode.Type

// How many jobs of one kind and purpose are in each state.
export const JobCounts = Schema.Struct({
  task: TaskKind,
  purpose: JobPurpose,
  // Now.
  queued: Schema.Int,
  running: Schema.Int,
  // Since the coordinator started keeping jobs.
  done: Schema.Int,
  failed: Schema.Int,
  // In the last 24 hours.
  doneLastDay: Schema.Int,
  failedLastDay: Schema.Int
})
export type JobCounts = typeof JobCounts.Type

// The jobs that finished in one hour.
export const JobsInHour = Schema.Struct({
  // The start of the hour.
  hour: Schema.DateTimeUtc,
  // Jobs delivered, by kind.
  done: Schema.Record(TaskKind, Schema.Int),
  failed: Schema.Int
})
export type JobsInHour = typeof JobsInHour.Type

// A job as anyone may see it: what kind it is, where it ran and how it went,
// but not what was asked or what came back, and not who asked.
export const RecentJob = Schema.Struct({
  jobId: JobId,
  task: TaskKind,
  purpose: JobPurpose,
  status: JobStatus,
  verification: Verification,
  // The node that ran it, or runs it now.
  nodeId: Schema.NullOr(NodeId),
  device: Schema.NullOr(Schema.String),
  price: Credits,
  createdAt: Schema.DateTimeUtc,
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  error: Schema.NullOr(JobErrorCode),
  // How far a train job has got.
  progress: Schema.NullOr(JobProgress)
})
export type RecentJob = typeof RecentJob.Type

// Where the network's credits are. Every amount is a sum over the whole
// ledger.
export const CreditsSummary = Schema.Struct({
  // Starter credits handed to new accounts.
  issued: Schema.Int,
  // Credits the operator gave client accounts.
  granted: Schema.Int,
  // Held now for jobs that are queued or running.
  held: Schema.Int,
  // Earned by nodes for jobs they delivered.
  paidToNodes: Schema.Int,
  // Kept by the network out of each delivered job.
  fees: Schema.Int,
  // Given back to payers for jobs that failed or failed a check.
  refunded: Schema.Int,
  // Taken from nodes that failed checks. Slashed credits are burned.
  slashed: Schema.Int,
  // What all user accounts hold together, and how many there are.
  userBalances: Schema.Int,
  users: Schema.Int,
  // What all client accounts hold together, and how many there are. A
  // client is an app the operator set up, such as dream-study's Darkroom.
  clientBalances: Schema.Int,
  clients: Schema.Int,
  // What all node accounts hold together.
  nodeBalances: Schema.Int,
  // The network's own account: fees in, canaries out. It may go below zero.
  treasury: Schema.Int
})
export type CreditsSummary = typeof CreditsSummary.Type

export const CheckCounts = Schema.Struct({
  passed: Schema.Int,
  failed: Schema.Int,
  disputed: Schema.Int
})
export type CheckCounts = typeof CheckCounts.Type

// Everything the status dashboard shows, in one read.
export const MeshStatus = Schema.Struct({
  generatedAt: Schema.DateTimeUtc,
  // The commit the coordinator runs, when it knows.
  version: Schema.NullOr(Schema.String),
  // The 200 nodes seen most recently, online ones first.
  nodes: Schema.Array(StatusNode),
  jobs: Schema.Struct({
    counts: Schema.Array(JobCounts),
    // The last 24 hours, oldest first. The last entry is the hour now under
    // way.
    hourly: Schema.Array(JobsInHour),
    // The 25 newest jobs, newest first.
    recent: Schema.Array(RecentJob)
  }),
  credits: CreditsSummary,
  checks: Schema.Struct({
    lastDay: CheckCounts,
    // The 20 newest checks, newest first.
    recent: Schema.Array(Check)
  }),
  prices: Prices
})
export type MeshStatus = typeof MeshStatus.Type

// Open to anyone, like /checks and /nodes/:id. It shows no job's input or
// output and no account.
export class StatusApi extends HttpApiGroup.make("status", { topLevel: true }).add(
  HttpApiEndpoint.get("status", "/status", {
    success: MeshStatus
  })
) {}
