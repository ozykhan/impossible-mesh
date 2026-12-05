import { assert, layer } from "@effect/vitest"
import { MeshApi } from "@impossible-mesh/protocol"
import { Effect, Layer } from "effect"
import { HttpServer } from "effect/http"
import { HttpApiTest } from "effect/http-api"
import { SystemHandlers } from "../src/Http.ts"

// A typed client wired straight to the handlers, with the same request
// encoding, routing and response decoding as a real server.
const makeClient = HttpApiTest.groups(MeshApi, ["system"])

layer(Layer.mergeAll(SystemHandlers, HttpServer.layerServices))("SystemApi", (it) => {
  it.effect("reports healthy", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const health = yield* client.health()
      assert.strictEqual(health.status, "ok")
    })
  )
})
