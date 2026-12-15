import { Schema } from "effect"
import { Credits } from "./Credits.ts"
import { JobId, NodeId, Sha256Hex, SignatureText } from "./Ids.ts"
import { JobInput, JobOutput } from "./Task.ts"

// queued -> leased -> done | failed, with leased -> queued when a lease expires.
export const JobStatus = Schema.Literals(["queued", "leased", "done", "failed"])
export type JobStatus = typeof JobStatus.Type

// Why a job failed:
//   expired             it was still queued when its expiry passed: no node took it in time
//   cancelled           the account that submitted it cancelled it
//   attempts_exhausted  its lease ran out on every attempt
//   model_error         the node reported that the model failed
//   invalid_output      the coordinator refused the result: blank, the wrong size, or a hash that does not match
//   timed_out           a train job ran far longer than its steps should take
export const JobErrorCode = Schema.Literals([
  "expired",
  "cancelled",
  "attempts_exhausted",
  "model_error",
  "invalid_output",
  "timed_out"
])
export type JobErrorCode = typeof JobErrorCode.Type

export const JobError = Schema.Struct({
  code: JobErrorCode,
  message: Schema.String
})
export type JobError = typeof JobError.Type

// Proof of where a job ran and what it cost. Anyone can check `signature`
// against the node's public key (its id) and the hash of the output.
export const Receipt = Schema.Struct({
  nodeId: NodeId,
  // The machine the node said it runs on, when it said: "Apple M2 Pro, 32 GB".
  device: Schema.NullOr(Schema.String),
  outputHash: Sha256Hex,
  signature: SignatureText,
  startedAt: Schema.DateTimeUtc,
  completedAt: Schema.DateTimeUtc,
  // What the job cost the account that submitted it. It is split between the
  // node and the network: `charged` = `paidToNode` + `fee`.
  charged: Credits,
  paidToNode: Credits,
  fee: Credits
})
export type Receipt = typeof Receipt.Type

// How far a long job has got, as its node last reported. Only train jobs
// report it.
export const JobProgress = Schema.Struct({
  step: Schema.Int,
  of: Schema.Int,
  // How long the rest should take at the pace so far, when the node knows.
  etaSeconds: Schema.NullOr(Schema.Int),
  updatedAt: Schema.DateTimeUtc
})
export type JobProgress = typeof JobProgress.Type

// Whether a finished job's result was checked against another node's:
//   unchecked  it was not picked for a check, or no other node was around to check it
//   pending    another node is running it again to compare
//   passed     another node made the same result
//   failed     the result was wrong: other nodes agreed on a different one. The
//              node was slashed and the price went back to the account
//   disputed   the nodes that ran it all disagreed, so nobody was blamed
export const Verification = Schema.Literals(["unchecked", "pending", "passed", "failed", "disputed"])
export type Verification = typeof Verification.Type

export const Job = Schema.Struct({
  id: JobId,
  status: JobStatus,
  input: JobInput,
  // How many times the job has been leased to a node. When it goes up, the
  // job has moved to another node.
  attempts: Schema.Int,
  createdAt: Schema.DateTimeUtc,
  // While queued: how many queued jobs of the same kind are ahead of it.
  queuePosition: Schema.NullOr(Schema.Int),
  // While leased: the node that has the job now, and since when.
  leasedBy: Schema.NullOr(NodeId),
  leasedAt: Schema.NullOr(Schema.DateTimeUtc),
  // When a job that is still queued fails as expired.
  expiresAt: Schema.NullOr(Schema.DateTimeUtc),
  // The only nodes allowed to take the job, when the submitter chose some.
  nodes: Schema.NullOr(Schema.Array(NodeId)),
  // The submitter's own reference for the job, if it gave one.
  clientRef: Schema.NullOr(Schema.String),
  // The credits held from the account when the job was submitted.
  price: Credits,
  // True once the job's price has gone back to the account: it failed, or its
  // result failed a check.
  refunded: Schema.Boolean,
  output: Schema.NullOr(JobOutput),
  receipt: Schema.NullOr(Receipt),
  verification: Verification,
  // Why the job failed, when it did.
  error: Schema.NullOr(JobError),
  // How far a train job has got. It stays after the job ends.
  progress: Schema.NullOr(JobProgress)
})
export type Job = typeof Job.Type
