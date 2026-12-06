import { BunHttpServer, BunRuntime } from "@effect/platform-bun"
import { Config, Duration, Layer } from "effect"
import { Digest, SecureRandom, Signature } from "effect/crypto"
import { HttpRouter } from "effect/http"
import { Accounts, ClientAccountsProvisioned } from "./Accounts.ts"
import { DashboardRoutes } from "./Dashboard.ts"
import { ApiRoutes, Sweeper } from "./Http.ts"
import { ImageStore } from "./ImageStore.ts"
import { JobQueue } from "./JobQueue.ts"
import { Ledger } from "./Ledger.ts"
import {
  ClientAccountsFromEnv,
  ImageSettingsFromEnv,
  LedgerSettingsFromEnv,
  VerificationSettingsFromEnv
} from "./Settings.ts"
import { SqlLive } from "./Sql.ts"
import { Status } from "./Status.ts"
import { Verification } from "./Verification.ts"

const CryptoLive = Layer.mergeAll(Signature.layerWebCrypto, Digest.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto)
)

// Accounts, the ledger, the job queue and its checks, all on the same
// database, and the images in the bucket. The status report reads them all.
const ServicesLive = Status.layer.pipe(
  Layer.provideMerge(JobQueue.layer),
  Layer.provideMerge(Verification.layer),
  Layer.provideMerge(Accounts.layer),
  Layer.provideMerge(Ledger.layer),
  Layer.provideMerge(ImageStore.fromEnv),
  Layer.provide(SqlLive),
  Layer.provideMerge(CryptoLive)
)

// The API, and the status dashboard at the root. The client accounts are set
// up first, so a client's key works from the first request.
const HttpServerLayer = HttpRouter.serve(Layer.mergeAll(ApiRoutes, DashboardRoutes)).pipe(
  Layer.provide(ClientAccountsProvisioned),
  Layer.provide(
    BunHttpServer.layerConfig({
      hostname: Config.String("HOST").pipe(Config.withDefault("0.0.0.0")),
      port: Config.Port("PORT").pipe(Config.withDefault(8787)),
      // On shutdown, give quick requests a moment to finish, then cut the
      // polls that are being held open. Workers just poll again.
      gracefulShutdownTimeout: Config.succeed(Duration.seconds(2)),
      // The largest request is a result with an image in it, base64 encoded.
      maxRequestBodySize: Config.succeed(20 * 1024 * 1024)
    })
  )
)

Layer.launch(
  Layer.mergeAll(HttpServerLayer, Sweeper).pipe(
    Layer.provide(ServicesLive),
    Layer.provide([LedgerSettingsFromEnv, ImageSettingsFromEnv, VerificationSettingsFromEnv, ClientAccountsFromEnv])
  )
).pipe(BunRuntime.runMain)
