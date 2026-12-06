import { HttpApi, OpenApi } from "effect/http-api"
import { SystemApi } from "./System.ts"

// The HTTP contract between the coordinator and everything that talks to it.
// The coordinator serves this API and the worker derives its typed client from
// it, so a change here is checked on both sides at compile time.
export class MeshApi extends HttpApi.make("impossible-mesh")
  .add(SystemApi)
  .annotateMerge(OpenApi.annotations({ title: "impossible-mesh coordinator API" })) {}
