import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Credits } from "./Credits.ts"
import { JobId, NodeId } from "./Ids.ts"
import { TaskKind } from "./Task.ts"

// Where a node stands with the network:
//   probation    new, and gets only canaries until it passes one
//   active       gets real jobs, and now and then a canary
//   quarantined  failed a check, and gets only canaries until it passes one
//   banned       failed a second check, and gets nothing
export const NodeStanding = Schema.Literals(["probation", "active", "quarantined", "banned"])
export type NodeStanding = typeof NodeStanding.Type

// How a result was checked:
//   canary  a job with a known answer, paid for by the network
//   rerun   a job run again on other nodes, compared with what they made
export const CheckKind = Schema.Literals(["canary", "rerun"])
export type CheckKind = typeof CheckKind.Type

//   passed    the result matched
//   failed    the result did not match: the node was slashed
//   disputed  no two nodes agreed, so nobody was blamed
export const CheckOutcome = Schema.Literals(["passed", "failed", "disputed"])
export type CheckOutcome = typeof CheckOutcome.Type

// One node's result, judged.
export const Check = Schema.Struct({
  id: Schema.Int,
  // The job whose result was judged. A canary or a re-run is a job of its own.
  jobId: JobId,
  nodeId: NodeId,
  task: TaskKind,
  kind: CheckKind,
  outcome: CheckOutcome,
  // What was compared, in words: "3 of 64 bits differ from the reference".
  detail: Schema.String,
  // The credits the node lost for it.
  slashed: Credits,
  // Where the node stood after this check.
  standing: NodeStanding,
  createdAt: Schema.DateTimeUtc
})
export type Check = typeof Check.Type

export const Checks = Schema.Struct({
  // Newest first.
  checks: Schema.Array(Check)
})
export type Checks = typeof Checks.Type

// A node's record, for anyone to see.
export const NodeReport = Schema.Struct({
  nodeId: NodeId,
  standing: NodeStanding,
  // Failed checks. The second one bans the node.
  strikes: Schema.Int,
  passed: Schema.Int,
  failed: Schema.Int,
  disputed: Schema.Int,
  // Jobs it delivered, checks included.
  jobsDone: Schema.Int,
  // The balance of the node's account: what it earned, less what it spent and
  // what it was slashed. Below zero when slashes took more than it had.
  balance: Schema.Int,
  tasks: Schema.Array(TaskKind),
  device: Schema.NullOr(Schema.String),
  firstSeenAt: Schema.DateTimeUtc,
  lastSeenAt: Schema.DateTimeUtc
})
export type NodeReport = typeof NodeReport.Type

export class NodeNotFound extends Schema.TaggedError<NodeNotFound>()(
  "NodeNotFound",
  { nodeId: Schema.String },
  { httpApiStatus: 404 }
) {}

// Open to anyone, so every check the network makes can be seen.
export class ChecksApi extends HttpApiGroup.make("checks", { topLevel: true }).add(
  // The latest 100 checks, or one node's.
  HttpApiEndpoint.get("checks", "/checks", {
    query: { nodeId: Schema.optional(NodeId) },
    success: Checks
  }),
  HttpApiEndpoint.get("node", "/nodes/:id", {
    params: { id: NodeId },
    success: NodeReport,
    error: NodeNotFound
  })
) {}
