import { Context, Duration, Effect, Layer, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { type BucketOptions, bucketOptionsFromEnv, makeS3Client } from "./Bucket.ts"

export class FileStoreError extends Schema.TaggedError<FileStoreError>()("FileStoreError", {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

// Where the files of the train lane are kept, by key: moodboard images
// (`moodboards/<id>/<n>`), LoRAs (`loras/<job id>.safetensors`) and their
// test renders (`renders/<job id>/<n>`).
//
// In a bucket, nodes download and upload through short-lived links, so a 90 MB
// LoRA never passes through the coordinator on its way in. In the database,
// for local development and tests, they go through the coordinator.
export class FileStore extends Context.Service<
  FileStore,
  {
    // Whether files are kept in a bucket, which nodes reach through links,
    // rather than in the database, which they reach through the coordinator.
    readonly inBucket: boolean
    put(key: string, bytes: Uint8Array, mime: string): Effect.Effect<void, FileStoreError>
    // Fails when the file is not there.
    read(key: string): Effect.Effect<Uint8Array, FileStoreError>
    exists(key: string): Effect.Effect<boolean, FileStoreError>
    // A link to download the file straight from the bucket. None when files
    // are kept in the database.
    downloadLink(key: string, lifetime: Duration.Duration): Effect.Effect<Option.Option<string>>
    // A link to PUT the file straight into the bucket. None when files are
    // kept in the database.
    uploadLink(key: string, lifetime: Duration.Duration): Effect.Effect<Option.Option<string>>
    remove(key: string): Effect.Effect<void, FileStoreError>
  }
>()("@impossible-mesh/coordinator/FileStore") {
  static readonly database = Layer.effect(
    FileStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const failed = (message: string) => (cause: unknown) => new FileStoreError({ message, cause })
      return FileStore.of({
        inBucket: false,
        put: (key, bytes, mime) =>
          sql`
            INSERT INTO files (key, mime, data, stored_at) VALUES (${key}, ${mime}, ${bytes}, now())
            ON CONFLICT (key) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data, stored_at = EXCLUDED.stored_at
          `.pipe(Effect.asVoid, Effect.mapError(failed(`Could not store ${key}`))),
        read: (key) =>
          sql<{ data: Uint8Array }>`SELECT data FROM files WHERE key = ${key}`.pipe(
            Effect.mapError(failed(`Could not read ${key}`)),
            Effect.flatMap((rows) =>
              rows[0] === undefined
                ? Effect.fail(new FileStoreError({ message: `${key} is not stored`, cause: null }))
                : Effect.succeed(new Uint8Array(rows[0].data))
            )
          ),
        exists: (key) =>
          sql<{ found: boolean }>`SELECT EXISTS (SELECT 1 FROM files WHERE key = ${key}) AS found`.pipe(
            Effect.map((rows) => rows[0]?.found === true),
            Effect.mapError(failed(`Could not look for ${key}`))
          ),
        downloadLink: () => Effect.succeedNone,
        uploadLink: () => Effect.succeedNone,
        remove: (key) =>
          sql`DELETE FROM files WHERE key = ${key}`.pipe(
            Effect.asVoid,
            Effect.mapError(failed(`Could not delete ${key}`))
          )
      })
    })
  )

  static readonly bucket = (options: BucketOptions) =>
    Layer.effect(
      FileStore,
      Effect.gen(function* () {
        const { client } = makeS3Client(options)
        const attempt = <A>(message: string, run: () => Promise<A>) =>
          Effect.tryPromise({ try: run, catch: (cause) => new FileStoreError({ message, cause }) })
        const seconds = (lifetime: Duration.Duration) => Math.max(1, Math.floor(Duration.toSeconds(lifetime)))
        return FileStore.of({
          inBucket: true,
          put: (key, bytes, mime) =>
            attempt(`Could not upload ${key} to the bucket`, () => client.write(key, bytes, { type: mime })).pipe(
              Effect.asVoid
            ),
          read: (key) => attempt(`Could not read ${key} from the bucket`, () => client.file(key).bytes()),
          exists: (key) => attempt(`Could not look for ${key} in the bucket`, () => client.exists(key)),
          downloadLink: (key, lifetime) =>
            Effect.succeedSome(client.presign(key, { method: "GET", expiresIn: seconds(lifetime) })),
          uploadLink: (key, lifetime) =>
            Effect.succeedSome(client.presign(key, { method: "PUT", expiresIn: seconds(lifetime) })),
          remove: (key) => attempt(`Could not delete ${key} from the bucket`, () => client.delete(key))
        })
      })
    )

  // The bucket named by the S3_* variables, or the database when they are not
  // set.
  static readonly fromEnv = Layer.unwrap(
    Effect.map(bucketOptionsFromEnv, (bucket) =>
      Option.isNone(bucket) ? FileStore.database : FileStore.bucket(bucket.value)
    )
  )
}
