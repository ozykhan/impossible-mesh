import { BunHttpServer, BunRuntime } from "@effect/platform-bun"
import { Config, Duration, Layer } from "effect"
import { Digest, SecureRandom, Signature } from "effect/crypto"
import { HttpRouter } from "effect/http"
import { ApiRoutes, Sweeper } from "./Http.ts"
import { JobQueue } from "./JobQueue.ts"
import { SqlLive } from "./Sql.ts"

const CryptoLive = Layer.mergeAll(Signature.layerWebCrypto, Digest.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto)
)

const QueueLive = JobQueue.layer.pipe(Layer.provide(SqlLive), Layer.provideMerge(CryptoLive))

const HttpServerLayer = HttpRouter.serve(ApiRoutes).pipe(
  Layer.provide(
    BunHttpServer.layerConfig({
      hostname: Config.String("HOST").pipe(Config.withDefault("0.0.0.0")),
      port: Config.Port("PORT").pipe(Config.withDefault(8787)),
      // On shutdown, give quick requests a moment to finish, then cut the
      // polls that are being held open. Workers just poll again.
      gracefulShutdownTimeout: Config.succeed(Duration.seconds(2))
    })
  )
)

Layer.launch(Layer.mergeAll(HttpServerLayer, Sweeper).pipe(Layer.provide(QueueLive))).pipe(BunRuntime.runMain)
