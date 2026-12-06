import { BunHttpServer, BunRuntime } from "@effect/platform-bun"
import { Config, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { ApiRoutes } from "./Http.ts"

const HttpServerLayer = HttpRouter.serve(ApiRoutes).pipe(
  Layer.provide(
    BunHttpServer.layerConfig({
      hostname: Config.String("HOST").pipe(Config.withDefault("0.0.0.0")),
      port: Config.Port("PORT").pipe(Config.withDefault(8787))
    })
  )
)

Layer.launch(HttpServerLayer).pipe(BunRuntime.runMain)
