import { expect, test } from "bun:test"
import { MeshApi } from "@impossible-mesh/protocol"
import { Effect, Layer } from "effect"
import { HttpServer } from "effect/http"
import { HttpApiTest } from "effect/http-api"
import { SystemHandlers } from "../src/Http.ts"

// A typed client wired straight to the handlers, with the same request
// encoding, routing and response decoding as a real server.
const makeClient = HttpApiTest.groups(MeshApi, ["system"])

const TestLayer = Layer.mergeAll(SystemHandlers, HttpServer.layerServices)

test("the system API reports healthy", () =>
  Effect.gen(function* () {
    const client = yield* makeClient
    const health = yield* client.health()
    expect(health.status).toBe("ok")
  }).pipe(Effect.provide(TestLayer), Effect.scoped, Effect.runPromise))
