import { join } from "node:path"
import { Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"

// The status dashboard's files: the page, and its script built from
// TypeScript when the coordinator starts.
const folder = join(import.meta.dir, "..", "dashboard")

class DashboardBuildError extends Schema.TaggedError<DashboardBuildError>()("DashboardBuildError", {
  message: Schema.String
}) {}

const failed = (cause: unknown) => new DashboardBuildError({ message: String(cause) })

const build = Effect.gen(function* () {
  const page = yield* Effect.tryPromise({ try: () => Bun.file(join(folder, "index.html")).text(), catch: failed })
  const result = yield* Effect.tryPromise({
    try: () => Bun.build({ entrypoints: [join(folder, "main.ts")], target: "browser", minify: true, throw: false }),
    catch: failed
  })
  const output = result.outputs[0]
  if (!result.success || output === undefined) {
    return yield* new DashboardBuildError({ message: result.logs.map(String).join("\n") || "the build made no script" })
  }
  const script = yield* Effect.tryPromise({ try: () => output.text(), catch: failed })
  return { page, script }
})

// The page is served at the coordinator's root. It reads GET /status, so the
// dashboard shows nothing that endpoint does not already show to anyone.
//
// A dashboard that fails to build must not keep the coordinator from serving
// workers and clients, so the failure is logged and the page says so.
export const DashboardRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const files = yield* build.pipe(
      Effect.tapError((error) => Effect.logError(`the status dashboard did not build: ${error.message}`)),
      Effect.option
    )
    const headers = { "cache-control": "no-cache" }
    if (files._tag === "None") {
      const broken = HttpServerResponse.text("The status dashboard did not build. The coordinator's log says why.", {
        status: 503
      })
      return Layer.mergeAll(HttpRouter.add("GET", "/", broken), HttpRouter.add("GET", "/dashboard.js", broken))
    }
    return Layer.mergeAll(
      HttpRouter.add(
        "GET",
        "/",
        HttpServerResponse.text(files.value.page, { contentType: "text/html; charset=utf-8", headers })
      ),
      HttpRouter.add(
        "GET",
        "/dashboard.js",
        HttpServerResponse.text(files.value.script, {
          contentType: "text/javascript; charset=utf-8",
          headers
        })
      )
    )
  })
)
