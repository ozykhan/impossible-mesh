import { MeshApi } from "@impossible-mesh/protocol"
import { Effect, Layer } from "effect"
import { HttpApiBuilder } from "effect/http-api"

export const SystemHandlers = HttpApiBuilder.group(
  MeshApi,
  "system",
  Effect.fn(function* (handlers) {
    return handlers.handleAll({
      health: () => Effect.succeed({ status: "ok" as const })
    })
  })
)

// Every route the coordinator serves. Add the handler layer of each new API
// group here.
export const ApiRoutes = HttpApiBuilder.layer(MeshApi, {
  openapiPath: "/openapi.json"
}).pipe(Layer.provide([SystemHandlers]))
