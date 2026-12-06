import { Schema } from "effect"
import { Credits } from "./Credits.ts"
import { JobId, NodeId, Sha256Hex, SignatureText } from "./Ids.ts"
import { JobInput, JobOutput } from "./Task.ts"

// queued -> leased -> done | failed, with leased -> queued when a lease expires.
export const JobStatus = Schema.Literals(["queued", "leased", "done", "failed"])
export type JobStatus = typeof JobStatus.Type

// Proof of where a job ran and what it cost. Anyone can check `signature`
// against the node's public key (its id) and the hash of the output.
export const Receipt = Schema.Struct({
  nodeId: NodeId,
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

export const Job = Schema.Struct({
  id: JobId,
  status: JobStatus,
  input: JobInput,
  // How many times the job has been leased to a node.
  attempts: Schema.Int,
  createdAt: Schema.DateTimeUtc,
  // The credits held from the account when the job was submitted.
  price: Credits,
  // True once a failed job's price has gone back to the account.
  refunded: Schema.Boolean,
  output: Schema.NullOr(JobOutput),
  receipt: Schema.NullOr(Receipt)
})
export type Job = typeof Job.Type
