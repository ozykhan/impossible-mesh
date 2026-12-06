import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Authorization } from "./Auth.ts"
import { Credits } from "./Credits.ts"
import { JobId } from "./Ids.ts"
import { Job } from "./Job.ts"
import { JobInput } from "./Task.ts"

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

// Submitting a job and reading it back need an API key. An account only ever
// sees its own jobs.
export class JobsApi extends HttpApiGroup.make("jobs")
  .add(
    // Holds the job's price from the account, then queues the job.
    HttpApiEndpoint.post("submit", "/", { payload: JobInput, success: Job, error: InsufficientCredits }),
    HttpApiEndpoint.get("get", "/:id", { params: { id: JobId }, success: Job, error: JobNotFound })
  )
  .middleware(Authorization)
  .prefix("/jobs") {}
