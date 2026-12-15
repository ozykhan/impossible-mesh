import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { Credits } from "./Credits.ts"
import { AccountId, JobId, LeaseToken, NodeId, Sha256Hex, SignatureText } from "./Ids.ts"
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

// The request header that carries the lease token when a worker fetches or
// uploads a file through the coordinator.
export const LeaseTokenHeader = "x-lease-token"

// A file a job needs, such as a moodboard image to train on or the LoRA to
// render with. `url` is a download link into the bucket, or a path on the
// coordinator to fetch with the lease token in the `x-lease-token` header.
export const AssignedFile = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)),
  //   train    an image to train on
  //   heldout  an image kept out of training, to score the LoRA against
  //   lora     a LoRA to render with
  role: Schema.Literals(["train", "heldout", "lora"]),
  // For an image to train on: its caption, trigger word included.
  caption: Schema.optional(Schema.String),
  sha256: Sha256Hex,
  bytes: Schema.Int,
  url: Schema.String
})
export type AssignedFile = typeof AssignedFile.Type

export const Assignment = Schema.Struct({
  jobId: JobId,
  leaseToken: LeaseToken,
  input: JobInput,
  leaseExpiresAt: Schema.DateTimeUtc,
  // How often to heartbeat to keep the lease.
  heartbeatIntervalMs: Schema.Int,
  // The files the job needs, when it needs any.
  files: Schema.optional(Schema.Array(AssignedFile))
})
export type Assignment = typeof Assignment.Type

export const PollResponse = Schema.Struct({
  assignment: Schema.NullOr(Assignment)
})
export type PollResponse = typeof PollResponse.Type

// How far a long job has got, sent with heartbeats.
export const ProgressReport = Schema.Struct({
  step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  of: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  secondsPerStep: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))
})
export type ProgressReport = typeof ProgressReport.Type

export const HeartbeatRequest = Schema.Struct({
  jobId: JobId,
  leaseToken: LeaseToken,
  progress: Schema.optional(ProgressReport)
})
export type HeartbeatRequest = typeof HeartbeatRequest.Type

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
  image: Schema.optional(Schema.Uint8ArrayFromBase64),
  // For a train job: the test renders, in the order the output lists them.
  // The LoRA file itself was uploaded before.
  renders: Schema.optional(Schema.Array(Schema.Uint8ArrayFromBase64).check(Schema.isMaxLength(16)))
})
export type ResultRequest = typeof ResultRequest.Type

// The largest LoRA file a node may upload.
export const MaxLoraBytes = 512 * 1024 * 1024

// A node asking where to upload a train job's LoRA file.
export const UploadLinkRequest = Schema.Struct({
  jobId: JobId,
  leaseToken: LeaseToken,
  sha256: Sha256Hex,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MaxLoraBytes }))
})
export type UploadLinkRequest = typeof UploadLinkRequest.Type

// Where to PUT the file: one link into the bucket, or, when the coordinator
// keeps files itself, several paths on the coordinator that each take a slice
// of it, with the lease token in the `x-lease-token` header.
export const UploadLink = Schema.Struct({
  parts: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      // The slice of the file this part holds, in bytes.
      offset: Schema.Int,
      length: Schema.Int
    })
  )
})
export type UploadLink = typeof UploadLink.Type

// The file is not one the job needs, or it is gone.
export class FileNotFound extends Schema.TaggedError<FileNotFound>()(
  "FileNotFound",
  { message: Schema.String },
  { httpApiStatus: 404 }
) {}

const fileBytes = Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }))
const leaseHeaders = { [LeaseTokenHeader]: LeaseToken }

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
    // Where to upload a train job's LoRA file, before handing in the result.
    HttpApiEndpoint.post("uploadLink", "/upload-link", {
      payload: UploadLinkRequest,
      success: UploadLink,
      error: LeaseLost
    }),
    // A file the leased job needs, when the coordinator keeps files itself
    // instead of in a bucket.
    HttpApiEndpoint.get("file", "/files/:jobId/:name", {
      params: { jobId: JobId, name: Schema.String },
      headers: leaseHeaders,
      success: fileBytes,
      error: [LeaseLost, FileNotFound]
    }),
    // One slice of an upload, when the coordinator keeps files itself.
    HttpApiEndpoint.put("uploadPart", "/uploads/:jobId/:part", {
      params: { jobId: JobId, part: Schema.FiniteFromString.check(Schema.isInt()) },
      headers: leaseHeaders,
      payload: fileBytes,
      error: LeaseLost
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
