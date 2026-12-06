import {
  type FailRequest,
  type InvalidOutput,
  type InvalidSignature,
  type LeaseLost,
  MeshApi,
  type NodeApiKey,
  type NodeBanned,
  type NodeApiKeyRequest,
  type PollRequest,
  type PollResponse,
  type ResultRequest,
  type ResultResponse
} from "@impossible-mesh/protocol"
import { Config, Context, type DateTime, Effect, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"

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
    heartbeat(
      lease: Pick<ResultRequest, "jobId" | "leaseToken">
    ): Effect.Effect<DateTime.Utc, LeaseLost | CoordinatorUnreachable>
    result(
      request: ResultRequest
    ): Effect.Effect<ResultResponse, LeaseLost | InvalidSignature | InvalidOutput | CoordinatorUnreachable>
    // Give up on a job this node cannot run.
    fail(request: FailRequest): Effect.Effect<void, LeaseLost | CoordinatorUnreachable>
    // Ask for an API key to this node's account, to spend what it earned.
    apiKey(request: NodeApiKeyRequest): Effect.Effect<NodeApiKey, InvalidSignature | CoordinatorUnreachable>
  }
>()("@impossible-mesh/worker/Coordinator") {
  static readonly layer = Layer.effect(
    Coordinator,
    Effect.gen(function* () {
      const baseUrl = yield* Config.URL("COORDINATOR_URL").pipe(Config.withDefault(new URL("http://localhost:8787")))
      yield* Effect.logInfo(`using coordinator at ${baseUrl.origin}`)

      const httpClient = yield* HttpClient.HttpClient
      const client = yield* HttpApiClient.group(MeshApi, { group: "workers", httpClient, baseUrl })

      const unreachable = (error: { readonly message: string }) =>
        new CoordinatorUnreachable({ message: error.message })
      const transport = { HttpClientError: unreachable, SchemaError: unreachable }

      return Coordinator.of({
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
