import { S3Client } from "bun"
import { Config, Effect, Option, Redacted } from "effect"

// An S3-compatible bucket, such as a Railway bucket.
export interface BucketOptions {
  readonly bucket: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly endpoint: string
  readonly region: string
  readonly virtualHostedStyle: boolean
}

export const makeS3Client = (options: BucketOptions): { readonly client: S3Client; readonly origin: string } => {
  // With virtual-hosted-style URLs the bucket is part of the host name, and
  // Bun expects it in the endpoint.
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
  return { client, origin: endpoint.origin }
}

// The bucket named by the S3_* variables, if they are set. On Railway, point
// them at the bucket's own variables: S3_BUCKET=${{Bucket.BUCKET}},
// S3_ENDPOINT=${{Bucket.ENDPOINT}} and so on.
export const bucketOptionsFromEnv = Effect.gen(function* () {
  const bucket = yield* Config.option(Config.NonEmptyString("S3_BUCKET"))
  if (Option.isNone(bucket)) {
    return Option.none<BucketOptions>()
  }
  return Option.some<BucketOptions>({
    bucket: bucket.value,
    accessKeyId: yield* Config.NonEmptyString("S3_ACCESS_KEY_ID"),
    secretAccessKey: yield* Config.Redacted("S3_SECRET_ACCESS_KEY").pipe(Config.map(Redacted.value)),
    endpoint: yield* Config.NonEmptyString("S3_ENDPOINT"),
    region: yield* Config.NonEmptyString("S3_REGION").pipe(Config.withDefault("auto")),
    virtualHostedStyle:
      (yield* Config.Literals(["virtual", "path"], "S3_URL_STYLE").pipe(Config.withDefault("virtual"))) === "virtual"
  })
})
