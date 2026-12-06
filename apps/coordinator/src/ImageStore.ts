import type { ImageMime, JobId } from "@impossible-mesh/protocol"
import { S3Client } from "bun"
import { Config, Context, Duration, Effect, Layer, Option, Redacted, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { ImageSettings } from "./Settings.ts"

export class ImageStoreError extends Schema.TaggedError<ImageStoreError>()("ImageStoreError", {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

// How a stored image is handed to the client: its bytes, or a short-lived
// link to download them from.
export type StoredImage =
  { readonly _tag: "Bytes"; readonly bytes: Uint8Array } | { readonly _tag: "Link"; readonly url: string }

// Where image bytes are kept, by job. A job has at most one image, so writing
// again replaces it.
export class ImageStore extends Context.Service<
  ImageStore,
  {
    put(jobId: JobId, bytes: Uint8Array, mime: ImageMime): Effect.Effect<void, ImageStoreError>
    open(jobId: JobId): Effect.Effect<StoredImage, ImageStoreError>
    remove(jobId: JobId): Effect.Effect<void, ImageStoreError>
  }
>()("@impossible-mesh/coordinator/ImageStore") {
  // Images kept in Postgres, next to everything else. For local development
  // and tests, where there is no bucket.
  static readonly database = Layer.effect(
    ImageStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const failed = (message: string) => (cause: unknown) => new ImageStoreError({ message, cause })

      return ImageStore.of({
        put: (jobId, bytes) =>
          sql`
            INSERT INTO image_blobs (job_id, data) VALUES (${jobId}, ${bytes})
            ON CONFLICT (job_id) DO UPDATE SET data = EXCLUDED.data
          `.pipe(Effect.asVoid, Effect.mapError(failed("Could not store the image"))),
        open: (jobId) =>
          sql<{ data: Uint8Array }>`SELECT data FROM image_blobs WHERE job_id = ${jobId}`.pipe(
            Effect.mapError(failed("Could not read the image")),
            Effect.flatMap((rows) =>
              rows[0] === undefined
                ? Effect.fail(new ImageStoreError({ message: "The image is not stored", cause: null }))
                : Effect.succeed<StoredImage>({ _tag: "Bytes", bytes: new Uint8Array(rows[0].data) })
            )
          ),
        remove: (jobId) =>
          sql`DELETE FROM image_blobs WHERE job_id = ${jobId}`.pipe(
            Effect.asVoid,
            Effect.mapError(failed("Could not delete the image"))
          )
      })
    })
  )

  // Images kept in an S3-compatible bucket, such as a Railway bucket. The
  // coordinator holds the bucket's keys: workers hand images to the
  // coordinator and clients download them through short-lived links, so
  // neither ever sees the keys.
  static readonly bucket = (options: {
    readonly bucket: string
    readonly accessKeyId: string
    readonly secretAccessKey: string
    readonly endpoint: string
    readonly region: string
    readonly virtualHostedStyle: boolean
  }) =>
    Layer.effect(
      ImageStore,
      Effect.gen(function* () {
        // With virtual-hosted-style URLs the bucket is part of the host name,
        // and Bun expects it in the endpoint.
        const endpoint = new URL(options.endpoint)
        if (options.virtualHostedStyle) {
          endpoint.hostname = `${options.bucket}.${endpoint.hostname}`
        }
        const client = new S3Client({
          bucket: options.bucket,
          accessKeyId: options.accessKeyId,
          secretAccessKey: options.secretAccessKey,
          endpoint: endpoint.origin,
          region: options.region,
          virtualHostedStyle: options.virtualHostedStyle
        })
        yield* Effect.logInfo(`keeping images in the bucket ${options.bucket} at ${endpoint.origin}`)
        const key = (jobId: JobId) => `images/${jobId}`
        const attempt = <A>(message: string, run: () => Promise<A>) =>
          Effect.tryPromise({ try: run, catch: (cause) => new ImageStoreError({ message, cause }) })

        return ImageStore.of({
          put: (jobId, bytes, mime) =>
            attempt("Could not upload the image to the bucket", () => client.write(key(jobId), bytes, { type: mime })),
          open: Effect.fn(function* (jobId) {
            const settings = yield* ImageSettings
            const url = client.presign(key(jobId), {
              method: "GET",
              expiresIn: Math.floor(Duration.toSeconds(settings.linkLifetime))
            })
            return { _tag: "Link", url } as const
          }),
          remove: (jobId) => attempt("Could not delete the image from the bucket", () => client.delete(key(jobId)))
        })
      })
    )

  // The bucket named by the S3_* variables, or the database when they are not
  // set. On Railway, point them at the bucket's own variables:
  // S3_BUCKET=${{Bucket.BUCKET}}, S3_ENDPOINT=${{Bucket.ENDPOINT}} and so on.
  static readonly fromEnv = Layer.unwrap(
    Effect.gen(function* () {
      const bucket = yield* Config.option(Config.NonEmptyString("S3_BUCKET"))
      if (Option.isNone(bucket)) {
        yield* Effect.logWarning(
          "S3_BUCKET is not set, so images are kept in the database. Use a bucket in production."
        )
        return ImageStore.database
      }
      return ImageStore.bucket({
        bucket: bucket.value,
        accessKeyId: yield* Config.NonEmptyString("S3_ACCESS_KEY_ID"),
        secretAccessKey: yield* Config.Redacted("S3_SECRET_ACCESS_KEY").pipe(Config.map(Redacted.value)),
        endpoint: yield* Config.NonEmptyString("S3_ENDPOINT"),
        region: yield* Config.NonEmptyString("S3_REGION").pipe(Config.withDefault("auto")),
        virtualHostedStyle:
          (yield* Config.Literals(["virtual", "path"], "S3_URL_STYLE").pipe(Config.withDefault("virtual"))) ===
          "virtual"
      })
    })
  )
}
