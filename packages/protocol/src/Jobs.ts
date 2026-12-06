import { Context, Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"
import { AccountId, JobId } from "./Ids.ts"
import { Job } from "./Job.ts"
import { JobInput } from "./Task.ts"

// The account an API key belongs to, available to every handler behind
// `Authorization`.
export class CurrentAccount extends Context.Service<CurrentAccount, { readonly id: AccountId }>()(
  "@impossible-mesh/protocol/CurrentAccount"
) {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  { message: Schema.String },
  { httpApiStatus: 401 }
) {}

export class JobNotFound extends Schema.TaggedError<JobNotFound>()(
  "JobNotFound",
  { id: JobId },
  { httpApiStatus: 404 }
) {}

// Requires `Authorization: Bearer <api key>`.
export class Authorization extends HttpApiMiddleware.Service<
  Authorization,
  { provides: CurrentAccount; requires: never }
>()("@impossible-mesh/protocol/Authorization", {
  requiredForClient: true,
  security: { bearer: HttpApiSecurity.bearer },
  error: Unauthorized
}) {}

// Submitting a job and reading it back are the only endpoints that need an API
// key. An account only ever sees its own jobs.
export class JobsApi extends HttpApiGroup.make("jobs")
  .add(
    HttpApiEndpoint.post("submit", "/", { payload: JobInput, success: Job }),
    HttpApiEndpoint.get("get", "/:id", { params: { id: JobId }, success: Job, error: JobNotFound })
  )
  .middleware(Authorization)
  .prefix("/jobs") {}
