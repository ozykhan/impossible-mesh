import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { Authorization } from "./Auth.ts"
import { Credits } from "./Credits.ts"
import { JobId, NodeId } from "./Ids.ts"
import { Job } from "./Job.ts"
import { type ImageMime, ImageSize, JobInput } from "./Task.ts"

// What a client sends to submit a job: the task itself, and how the network
// should handle it.
export const SubmitJob = Schema.Struct({
  input: JobInput,
  // A job that no node has taken this many seconds after it was submitted
  // fails as `expired` instead of waiting on. Without it a job waits until a
  // node takes it, however long that is.
  expiresInSeconds: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86_400 }))),
  // Only these nodes may take the job. Nobody checks results yet, so this
  // keeps a prompt away from nodes the client does not know.
  nodes: Schema.optional(Schema.Array(NodeId).check(Schema.isMinLength(1), Schema.isMaxLength(100))),
  // The client's own id for the job. Submitting again with a reference the
  // account has used before returns the job made the first time and charges
  // nothing, so a submit that timed out can be retried safely.
  clientRef: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)))
})
export type SubmitJob = typeof SubmitJob.Type

export class JobNotFound extends Schema.TaggedError<JobNotFound>()(
  "JobNotFound",
  { id: JobId },
  { httpApiStatus: 404 }
) {}

// The account cannot afford the job. Nothing was queued and nothing was
// charged.
export class InsufficientCredits extends Schema.TaggedError<InsufficientCredits>()(
  "InsufficientCredits",
  {
    message: Schema.String,
    // What the job costs.
    price: Credits,
    // What the account can spend.
    balance: Schema.Int
  },
  { httpApiStatus: 402 }
) {}

// The network does not make images of the size asked for. Nothing was queued
// and nothing was charged.
export class UnsupportedImageSize extends Schema.TaggedError<UnsupportedImageSize>()(
  "UnsupportedImageSize",
  {
    message: Schema.String,
    // The sizes that are accepted.
    sizes: Schema.Array(ImageSize)
  },
  { httpApiStatus: 400 }
) {}

// The job cannot run as asked: a train job's moodboard is not the account's,
// has too few images or is already being trained on, or an image job names a
// LoRA the account does not have. Nothing was queued and nothing was charged.
export class JobRefused extends Schema.TaggedError<JobRefused>()(
  "JobRefused",
  { message: Schema.String },
  { httpApiStatus: 400 }
) {}

// The job has no image to fetch: it is not an image job, it is not done yet,
// or its image has been deleted (images are kept for a day).
export class ImageNotFound extends Schema.TaggedError<ImageNotFound>()(
  "ImageNotFound",
  { id: JobId, message: Schema.String },
  { httpApiStatus: 404 }
) {}

const imageBytes = (contentType: ImageMime) => Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array({ contentType }))

// Submitting a job and reading it back need an API key. An account only ever
// sees its own jobs.
export class JobsApi extends HttpApiGroup.make("jobs")
  .add(
    // Holds the job's price from the account, then queues the job.
    HttpApiEndpoint.post("submit", "/", {
      payload: SubmitJob,
      success: Job,
      error: [InsufficientCredits, UnsupportedImageSize, JobRefused]
    }),
    HttpApiEndpoint.get("get", "/:id", { params: { id: JobId }, success: Job, error: JobNotFound }),
    // Fails a job that is queued or running as `cancelled` and refunds it. A
    // node working on it loses its lease at its next heartbeat. A job that is
    // already finished is returned as it is.
    HttpApiEndpoint.post("cancel", "/:id/cancel", { params: { id: JobId }, success: Job, error: JobNotFound }),
    // The image of a finished image job. Answers with the bytes, or with a
    // redirect to a short-lived download link.
    HttpApiEndpoint.get("image", "/:id/image", {
      params: { id: JobId },
      success: [imageBytes("image/png"), imageBytes("image/jpeg"), imageBytes("image/webp")],
      error: ImageNotFound
    })
  )
  .middleware(Authorization)
  .prefix("/jobs") {}
