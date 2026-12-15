import { HttpApi, OpenApi } from "effect/http-api"
import { AccountsApi } from "./Accounts.ts"
import { ChecksApi } from "./Checks.ts"
import { JobsApi } from "./Jobs.ts"
import { LorasApi } from "./Loras.ts"
import { MoodboardsApi } from "./Moodboards.ts"
import { StatusApi } from "./Status.ts"
import { SystemApi } from "./System.ts"
import { WorkersApi } from "./Workers.ts"

// The HTTP contract between the coordinator and everything that talks to it.
// The coordinator serves this API and the worker derives its typed client from
// it, so a change here is checked on both sides at compile time.
export class MeshApi extends HttpApi.make("impossible-mesh")
  .add(SystemApi)
  .add(AccountsApi)
  .add(JobsApi)
  .add(MoodboardsApi)
  .add(LorasApi)
  .add(WorkersApi)
  .add(ChecksApi)
  .add(StatusApi)
  .annotateMerge(OpenApi.annotations({ title: "impossible-mesh coordinator API" })) {}
