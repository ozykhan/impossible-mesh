import { MeshApi } from "@impossible-mesh/protocol"
import { Config, Context, Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"

// The worker's typed client for the coordinator API. The worker only ever
// connects out to the coordinator and never accepts inbound connections.
export class Coordinator extends Context.Service<Coordinator, HttpApiClient.ForApi<typeof MeshApi>>()(
  "@impossible-mesh/worker/Coordinator"
) {
  static readonly layer = Layer.effect(
    Coordinator,
    Effect.gen(function* () {
      const baseUrl = yield* Config.URL("COORDINATOR_URL").pipe(Config.withDefault(new URL("http://localhost:8787")))
      yield* Effect.logInfo(`using coordinator at ${baseUrl.origin}`)
      return yield* HttpApiClient.make(MeshApi, { baseUrl })
    })
  ).pipe(Layer.provide(FetchHttpClient.layer))
}
