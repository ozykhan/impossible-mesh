import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Credits } from "./Credits.ts"
import { AccountId, JobId, LeaseToken, NodeId, SignatureText } from "./Ids.ts"
import { Capabilities, JobInput, JobOutput } from "./Task.ts"

export class InvalidSignature extends Schema.TaggedError<InvalidSignature>()(
  "InvalidSignature",
  { message: Schema.String },
  { httpApiStatus: 401 }
) {}

// The node failed two checks and gets no more jobs. Its key is spent: a new
// key starts over on probation.
export class NodeBanned extends Schema.TaggedError<NodeBanned>()(
  "NodeBanned",
  { message: Schema.String },
  { httpApiStatus: 403 }
) {}

// The lease is gone: it expired and the job went back in the queue, or the job
// is already finished. The worker should drop the job.
export class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", { jobId: JobId }, { httpApiStatus: 409 }) {}

export const PollRequest = Schema.Struct({
  nodeId: NodeId,
  capabilities: Capabilities,
  // Milliseconds since the epoch, signed with the node's key to prove the
  // request comes from the holder of `nodeId`.
  timestamp: Schema.Int,
  signature: SignatureText,
  // How long the coordinator may hold the request open waiting for a job.
  waitSeconds: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30 })))
})
export type PollRequest = typeof PollRequest.Type

export const Assignment = Schema.Struct({
  jobId: JobId,
  leaseToken: LeaseToken,
  input: JobInput,
  leaseExpiresAt: Schema.DateTimeUtc,
  // How often to heartbeat to keep the lease.
  heartbeatIntervalMs: Schema.Int
})
export type Assignment = typeof Assignment.Type

export const PollResponse = Schema.Struct({
  assignment: Schema.NullOr(Assignment)
})
export type PollResponse = typeof PollResponse.Type

export const HeartbeatRequest = Schema.Struct({
  jobId: JobId,
  leaseToken: LeaseToken
})

export const HeartbeatResponse = Schema.Struct({
  leaseExpiresAt: Schema.DateTimeUtc
})

export const ResultRequest = Schema.Struct({
  jobId: JobId,
  leaseToken: LeaseToken,
  output: JobOutput,
  // The node's signature over the job id and the hash of `output`.
  signature: SignatureText,
  // For an image job: the image's bytes, base64 encoded in the request. Their
  // SHA-256 must be the one in `output`.
  image: Schema.optional(Schema.Uint8ArrayFromBase64)
})
export type ResultRequest = typeof ResultRequest.Type

// The coordinator refused the result: the image is blank, the wrong size, or
// not the one the output describes. The job has been failed as
// `invalid_output` and the payer refunded, so the node is not paid.
export class InvalidOutput extends Schema.TaggedError<InvalidOutput>()(
  "InvalidOutput",
  { jobId: JobId, message: Schema.String },
  { httpApiStatus: 422 }
) {}

// A node telling the coordinator that it could not run the job, for example
// because the model crashed. The job fails as `model_error` at once, instead
// of waiting for the lease to run out.
export const FailRequest = Schema.Struct({
  jobId: JobId,
  leaseToken: LeaseToken,
  // What went wrong, as the client will see it.
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000))
})
export type FailRequest = typeof FailRequest.Type

export const ResultResponse = Schema.Struct({
  // What the job paid into the node's account.
  earned: Credits
})
export type ResultResponse = typeof ResultResponse.Type

// A node asking for an API key to its own account, so it can spend what it
// earned. Signed like a poll, so only the holder of the node's key can ask.
export const NodeApiKeyRequest = Schema.Struct({
  nodeId: NodeId,
  timestamp: Schema.Int,
  signature: SignatureText
})
export type NodeApiKeyRequest = typeof NodeApiKeyRequest.Type

export const NodeApiKey = Schema.Struct({
  accountId: AccountId,
  // Shown once. It replaces any API key issued to this node before.
  apiKey: Schema.String,
  balance: Schema.Int
})
export type NodeApiKey = typeof NodeApiKey.Type

// Open to anyone: a worker needs no account and no approval, only its own
// keypair. Workers call the coordinator and are never called back.
export class WorkersApi extends HttpApiGroup.make("workers")
  .add(
    // Long-poll for a job. This is also how a node announces itself and stays
    // listed as online.
    HttpApiEndpoint.post("poll", "/poll", {
      payload: PollRequest,
      success: PollResponse,
      error: [InvalidSignature, NodeBanned]
    }),
    HttpApiEndpoint.post("heartbeat", "/heartbeat", {
      payload: HeartbeatRequest,
      success: HeartbeatResponse,
      error: LeaseLost
    }),
    // Hand in the output. The node is paid here, into its own account.
    HttpApiEndpoint.post("result", "/result", {
      payload: ResultRequest,
      success: ResultResponse,
      error: [LeaseLost, InvalidSignature, InvalidOutput]
    }),
    // Give up on a job the node cannot run.
    HttpApiEndpoint.post("fail", "/fail", {
      payload: FailRequest,
      error: LeaseLost
    }),
    // Every node has an account that its earnings go to. This issues an API
    // key for it, which works like any other account's key.
    HttpApiEndpoint.post("apiKey", "/api-key", {
      payload: NodeApiKeyRequest,
      success: NodeApiKey,
      error: InvalidSignature
    })
  )
  .prefix("/workers") {}
