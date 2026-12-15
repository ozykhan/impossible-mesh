import {
  type FailRequest,
  type HeartbeatRequest,
  type InvalidOutput,
  type InvalidSignature,
  type LeaseLost,
  type LeaseToken,
  LeaseTokenHeader,
  MeshApi,
  type NodeApiKey,
  type NodeBanned,
  type NodeApiKeyRequest,
  type PollRequest,
  type PollResponse,
  type ResultRequest,
  type ResultResponse,
  type UploadLink,
  type UploadLinkRequest
} from "@impossible-mesh/protocol"
import { Context, type DateTime, Effect, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { Settings } from "./Settings.ts"

// The coordinator could not be reached, or answered with something that is not
// part of the API. Always worth trying again later.
export class CoordinatorUnreachable extends Schema.TaggedError<CoordinatorUnreachable>()("CoordinatorUnreachable", {
  message: Schema.String
}) {}

// The worker's side of the coordinator's worker endpoints. The worker only
// ever connects out to the coordinator and never accepts inbound connections.
export class Coordinator extends Context.Service<
  Coordinator,
  {
    poll(request: PollRequest): Effect.Effect<PollResponse, InvalidSignature | NodeBanned | CoordinatorUnreachable>
    heartbeat(request: HeartbeatRequest): Effect.Effect<DateTime.Utc, LeaseLost | CoordinatorUnreachable>
    result(
      request: ResultRequest
    ): Effect.Effect<ResultResponse, LeaseLost | InvalidSignature | InvalidOutput | CoordinatorUnreachable>
    // Give up on a job this node cannot run.
    fail(request: FailRequest): Effect.Effect<void, LeaseLost | CoordinatorUnreachable>
    // Ask for an API key to this node's account, to spend what it earned.
    apiKey(request: NodeApiKeyRequest): Effect.Effect<NodeApiKey, InvalidSignature | CoordinatorUnreachable>
    // Where to upload a train job's LoRA.
    uploadLink(request: UploadLinkRequest): Effect.Effect<UploadLink, LeaseLost | CoordinatorUnreachable>
    // Fetch a file a job needs, from a link into the bucket or from a path on
    // the coordinator, which wants the lease token.
    download(url: string, leaseToken: LeaseToken): Effect.Effect<Uint8Array, CoordinatorUnreachable>
    // PUT bytes to an upload link, the same way.
    upload(url: string, leaseToken: LeaseToken, bytes: Uint8Array): Effect.Effect<void, CoordinatorUnreachable>
  }
>()("@impossible-mesh/worker/Coordinator") {
  static readonly layer = Layer.effect(
    Coordinator,
    Effect.gen(function* () {
      const { coordinatorUrl: baseUrl } = yield* Settings
      yield* Effect.logInfo(`using coordinator at ${baseUrl.origin}`)

      const httpClient = yield* HttpClient.HttpClient
      const client = yield* HttpApiClient.group(MeshApi, { group: "workers", httpClient, baseUrl })

      const unreachable = (error: { readonly message: string }) =>
        new CoordinatorUnreachable({ message: error.message })
      const transport = { HttpClientError: unreachable, SchemaError: unreachable }

      // A path is on the coordinator and needs the lease token. A full URL is
      // a signed link into the bucket, which must get nothing extra.
      const fileRequest = (request: HttpClientRequest.HttpClientRequest, url: string, leaseToken: LeaseToken) =>
        URL.canParse(url)
          ? request
          : request.pipe(
              HttpClientRequest.setUrl(new URL(url, baseUrl)),
              HttpClientRequest.setHeader(LeaseTokenHeader, leaseToken)
            )
      const transfer = <A>(what: string, url: string, effect: Effect.Effect<A, unknown>) =>
        effect.pipe(
          Effect.mapError(
            (error) =>
              new CoordinatorUnreachable({
                message: `Could not ${what} ${URL.canParse(url) ? new URL(url).pathname : url}: ${(error as { message?: string }).message ?? String(error)}`
              })
          )
        )
      const okClient = HttpClient.filterStatusOk(httpClient)

      return Coordinator.of({
        uploadLink: (payload) => client.uploadLink({ payload }).pipe(Effect.catchTags(transport)),
        download: (url, leaseToken) =>
          transfer(
            "download",
            url,
            okClient.execute(fileRequest(HttpClientRequest.get(url), url, leaseToken)).pipe(
              Effect.flatMap((response) => response.arrayBuffer),
              Effect.map((buffer) => new Uint8Array(buffer))
            )
          ),
        upload: (url, leaseToken, bytes) =>
          transfer(
            "upload to",
            url,
            okClient
              .execute(
                fileRequest(
                  HttpClientRequest.put(url).pipe(HttpClientRequest.bodyUint8Array(bytes, "application/octet-stream")),
                  url,
                  leaseToken
                )
              )
              .pipe(Effect.asVoid)
          ),
        poll: (payload) => client.poll({ payload }).pipe(Effect.catchTags(transport)),
        heartbeat: (payload) =>
          client.heartbeat({ payload }).pipe(
            Effect.map((response) => response.leaseExpiresAt),
            Effect.catchTags(transport)
          ),
        result: (payload) => client.result({ payload }).pipe(Effect.catchTags(transport)),
        fail: (payload) => client.fail({ payload }).pipe(Effect.catchTags(transport)),
        apiKey: (payload) => client.apiKey({ payload }).pipe(Effect.catchTags(transport))
      })
    })
  ).pipe(Layer.provide(FetchHttpClient.layer))
}
