import { createServer } from "node:http"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Config, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { ApiRoutes } from "./Http.ts"

const HttpServerLayer = HttpRouter.serve(ApiRoutes).pipe(
  Layer.provide(
    NodeHttpServer.layerConfig(createServer, {
      port: Config.Port("PORT").pipe(Config.withDefault(8787))
    })
  )
)

Layer.launch(HttpServerLayer).pipe(NodeRuntime.runMain)
