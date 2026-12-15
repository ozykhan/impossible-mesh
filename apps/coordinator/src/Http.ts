import {
  Authorization,
  CurrentAccount,
  InvalidSignature,
  LeaseTokenHeader,
  MeshApi,
  NodeBanned,
  type NodeId,
  Signing,
  TaskKind,
  Unauthorized
} from "@impossible-mesh/protocol"
import { Clock, Duration, Effect, Layer, Option, Redacted, Schedule } from "effect"
import { Signature } from "effect/crypto"
import { HttpMiddleware, type HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Accounts } from "./Accounts.ts"
import { JobQueue } from "./JobQueue.ts"
import { Ledger } from "./Ledger.ts"
import { LedgerSettings, QueueSettings } from "./Settings.ts"
import { Status } from "./Status.ts"
import { type StoredFile, Training } from "./Training.ts"
import { Verification } from "./Verification.ts"

export const SystemHandlers = HttpApiBuilder.group(
  MeshApi,
  "system",
  Effect.fn(function* (handlers) {
    const queue = yield* JobQueue
    return handlers.handleAll({
      health: () => Effect.succeed({ status: "ok" as const }),
      prices: Effect.fn(function* () {
        const settings = yield* LedgerSettings
        return {
          tasks: TaskKind.literals.map((task) => ({
            task,
            price: settings.prices[task],
            per: task === "train" ? ("step" as const) : ("job" as const)
          })),
          loraImagePrice: settings.loraImagePrice,
          feePercent: settings.feePercent,
          starterCredits: settings.starterCredits
        }
      }),
      network: () => queue.network
    })
  })
)

// Where a request came from: the header a trusted proxy sets when one is
// configured, otherwise the address of the connection itself.
export const clientAddress = (
  request: HttpServerRequest.HttpServerRequest,
  header: Option.Option<string>
): Option.Option<string> =>
  header.pipe(
    Option.flatMapNullishOr((name) => request.headers[name]),
    Option.orElse(() => request.remoteAddress)
  )

// How many ledger entries an account can read back at once.
const entriesLimit = 100

export const AccountsHandlers = HttpApiBuilder.group(
  MeshApi,
  "accounts",
  Effect.fn(function* (handlers) {
    const accounts = yield* Accounts
    const ledger = yield* Ledger
    const queue = yield* JobQueue
    return handlers.handleAll({
      create: Effect.fn(function* ({ request }) {
        const settings = yield* LedgerSettings
        return yield* accounts.create(clientAddress(request, settings.clientAddressHeader))
      }),
      balance: Effect.fn(function* () {
        const account = yield* CurrentAccount
        return {
          accountId: account.id,
          balance: yield* ledger.balance(account.id),
          held: yield* queue.held(account.id)
        }
      }),
      entries: Effect.fn(function* () {
        const account = yield* CurrentAccount
        return { entries: yield* ledger.entries(account.id, entriesLimit) }
      })
    })
  })
)

// Turns the bearer API key into the account it belongs to.
export const AuthorizationLive = Layer.effect(
  Authorization,
  Effect.gen(function* () {
    const accounts = yield* Accounts
    return Authorization.of({
      bearer: Effect.fn(function* (httpEffect, { credential }) {
        const account = yield* accounts.authenticate(Redacted.value(credential))
        if (Option.isNone(account)) {
          return yield* new Unauthorized({ message: "Missing or unknown API key" })
        }
        return yield* Effect.provideService(httpEffect, CurrentAccount, { id: account.value })
      })
    })
  })
)

export const JobsHandlers = HttpApiBuilder.group(
  MeshApi,
  "jobs",
  Effect.fn(function* (handlers) {
    const queue = yield* JobQueue
    return handlers.handleAll({
      submit: Effect.fn(function* ({ payload }) {
        const account = yield* CurrentAccount
        return yield* queue.submit(account.id, payload)
      }),
      get: Effect.fn(function* ({ params }) {
        const account = yield* CurrentAccount
        return yield* queue.get(account.id, params.id)
      }),
      cancel: Effect.fn(function* ({ params }) {
        const account = yield* CurrentAccount
        return yield* queue.cancel(account.id, params.id)
      }),
      // The bytes when the coordinator keeps them itself, otherwise a redirect
      // to a short-lived link into the bucket.
      image: Effect.fn(function* ({ params }) {
        const account = yield* CurrentAccount
        const image = yield* queue.image(account.id, params.id)
        const headers = { "cache-control": "private, no-store" }
        return image._tag === "Bytes"
          ? HttpServerResponse.uint8Array(image.bytes, { contentType: image.mime, headers })
          : HttpServerResponse.redirect(image.url, { status: 302, headers })
      })
    })
  })
)

// A moodboard's images, uploaded one at a time.
export const MoodboardsHandlers = HttpApiBuilder.group(
  MeshApi,
  "moodboards",
  Effect.fn(function* (handlers) {
    const training = yield* Training
    return handlers.handleAll({
      create: Effect.fn(function* ({ payload }) {
        const account = yield* CurrentAccount
        return yield* training.createMoodboard(account.id, payload)
      }),
      addImage: Effect.fn(function* ({ params, payload }) {
        const account = yield* CurrentAccount
        return yield* training.addImage(account.id, params.id, payload)
      }),
      get: Effect.fn(function* ({ params }) {
        const account = yield* CurrentAccount
        return yield* training.moodboard(account.id, params.id)
      })
    })
  })
)

// The bytes when the coordinator keeps them itself, otherwise a redirect to a
// short-lived link into the bucket.
const fileResponse = (file: StoredFile & { readonly mime: string }) => {
  const headers = { "cache-control": "private, no-store" }
  return file._tag === "Bytes"
    ? HttpServerResponse.uint8Array(file.bytes, { contentType: file.mime, headers })
    : HttpServerResponse.redirect(file.url, { status: 302, headers })
}

// An account's LoRAs.
export const LorasHandlers = HttpApiBuilder.group(
  MeshApi,
  "loras",
  Effect.fn(function* (handlers) {
    const training = yield* Training
    return handlers.handleAll({
      list: Effect.fn(function* () {
        const account = yield* CurrentAccount
        return { loras: yield* training.loras(account.id) }
      }),
      get: Effect.fn(function* ({ params }) {
        const account = yield* CurrentAccount
        return yield* training.lora(account.id, params.id)
      }),
      delete: Effect.fn(function* ({ params }) {
        const account = yield* CurrentAccount
        yield* training.deleteLora(account.id, params.id)
      }),
      file: Effect.fn(function* ({ params }) {
        const account = yield* CurrentAccount
        const file = yield* training.loraFile(account.id, params.id)
        return fileResponse({ ...file, mime: "application/octet-stream" })
      }),
      render: Effect.fn(function* ({ params }) {
        const account = yield* CurrentAccount
        return fileResponse(yield* training.loraRender(account.id, params.id, params.n))
      })
    })
  })
)

export const WorkersHandlers = HttpApiBuilder.group(
  MeshApi,
  "workers",
  Effect.fn(function* (handlers) {
    const queue = yield* JobQueue
    const training = yield* Training
    const accounts = yield* Accounts
    const verification = yield* Verification
    const signer = yield* Signature.Signature

    // A request that carries a timestamp signed with the node's key. The
    // signature proves the caller holds the key, and the skew limit stops an
    // old signed request from being replayed.
    const verifyFresh = Effect.fnUntraced(function* (
      request: { readonly nodeId: NodeId; readonly timestamp: number; readonly signature: string },
      message: (timestamp: number) => Uint8Array
    ) {
      const settings = yield* QueueSettings
      const now = yield* Clock.currentTimeMillis
      if (Math.abs(now - request.timestamp) > Duration.toMillis(settings.maxClockSkew)) {
        return yield* new InvalidSignature({ message: "The timestamp is too far from the coordinator's clock" })
      }
      const valid = yield* Signing.verify(request.nodeId, request.signature, message(request.timestamp)).pipe(
        Effect.provideService(Signature.Signature, signer)
      )
      if (!valid) {
        return yield* new InvalidSignature({ message: "The request is not signed by the node's key" })
      }
    })

    return handlers.handleAll({
      poll: Effect.fn(function* ({ payload }) {
        const settings = yield* QueueSettings
        const startedAt = yield* Clock.currentTimeMillis
        yield* verifyFresh(payload, Signing.pollMessage)

        yield* queue.seen(payload.nodeId, payload.capabilities)
        const node = yield* verification.standing(payload.nodeId)
        if (Option.isSome(node) && node.value.standing === "banned") {
          return yield* new NodeBanned({
            message: `This node failed ${node.value.strikes} checks and is banned. Its record is at /nodes/${payload.nodeId}`
          })
        }

        // Hold the request open until a job turns up or the wait runs out.
        // Handlers are uninterruptible by default, so the wait is marked
        // interruptible: when the worker hangs up or the coordinator shuts
        // down, the poll stops here and never leases a job to nobody.
        const wait = Duration.min(Duration.seconds(payload.waitSeconds ?? 0), settings.maxPollWait)
        const deadline = startedAt + Duration.toMillis(wait)
        while (true) {
          const assignment = yield* queue.lease(payload.nodeId, payload.capabilities)
          if (Option.isSome(assignment)) {
            return { assignment: assignment.value }
          }
          const now = yield* Clock.currentTimeMillis
          if (now + Duration.toMillis(settings.pollInterval) > deadline) {
            return { assignment: null }
          }
          yield* Effect.interruptible(Effect.sleep(settings.pollInterval))
        }
      }),
      heartbeat: Effect.fn(function* ({ payload }) {
        const leaseExpiresAt = yield* queue.heartbeat(payload.jobId, payload.leaseToken, payload.progress)
        return { leaseExpiresAt }
      }),
      result: ({ payload }) =>
        queue.complete(
          payload.jobId,
          payload.leaseToken,
          payload.output,
          payload.signature,
          payload.image,
          payload.renders
        ),
      uploadLink: ({ payload }) => training.uploadLink(payload),
      file: ({ headers, params }) => training.file(params.jobId, headers[LeaseTokenHeader], params.name),
      uploadPart: ({ headers, params, payload }) =>
        training.uploadPart(params.jobId, headers[LeaseTokenHeader], params.part, payload),
      fail: ({ payload }) => queue.fail(payload.jobId, payload.leaseToken, payload.reason),
      apiKey: Effect.fn(function* ({ payload }) {
        yield* verifyFresh(payload, Signing.apiKeyMessage)
        return yield* accounts.issueNodeApiKey(payload.nodeId)
      })
    })
  })
)

// Every check the network makes, open to anyone.
export const ChecksHandlers = HttpApiBuilder.group(
  MeshApi,
  "checks",
  Effect.fn(function* (handlers) {
    const verification = yield* Verification
    return handlers.handleAll({
      checks: ({ query }) =>
        Effect.map(verification.checks(Option.fromUndefinedOr(query.nodeId)), (checks) => ({ checks })),
      node: ({ params }) => verification.node(params.id)
    })
  })
)

// The network at a glance, for the status dashboard. Open to anyone. Every
// open dashboard reads it every few seconds, so these reads are not logged.
export const StatusHandlers = HttpApiBuilder.group(
  MeshApi,
  "status",
  Effect.fn(function* (handlers) {
    const status = yield* Status
    return handlers.handleAll({
      status: () => HttpMiddleware.withLoggerDisabled(status.report)
    })
  })
)

// Every route the coordinator serves. Add the handler layer of each new API
// group here.
export const ApiRoutes = HttpApiBuilder.layer(MeshApi, {
  openapiPath: "/openapi.json"
}).pipe(
  Layer.provide([
    SystemHandlers,
    AccountsHandlers,
    JobsHandlers,
    MoodboardsHandlers,
    LorasHandlers,
    WorkersHandlers,
    ChecksHandlers,
    StatusHandlers
  ]),
  Layer.provide(AuthorizationLive)
)

// For as long as the coordinator runs: puts jobs whose lease ran out back in
// the queue, fails queued jobs that expired, settles checks that stalled, and
// deletes old images.
export const Sweeper = Layer.effectDiscard(
  Effect.gen(function* () {
    const queue = yield* JobQueue
    const verification = yield* Verification
    const training = yield* Training
    const settings = yield* QueueSettings
    yield* queue.sweep.pipe(
      Effect.tap(({ expired, failed, requeued }) =>
        failed + requeued > 0 || expired > 0
          ? Effect.logInfo(
              `leases expired: ${requeued} job(s) requeued, ${failed} failed; ${expired} queued job(s) expired`
            )
          : Effect.void
      ),
      Effect.tap(({ timedOut }) => (timedOut > 0 ? Effect.logInfo(`${timedOut} train job(s) timed out`) : Effect.void)),
      Effect.repeat(Schedule.spaced(settings.sweepInterval)),
      Effect.forkScoped
    )
    yield* verification.sweep.pipe(Effect.repeat(Schedule.spaced(settings.sweepInterval)), Effect.forkScoped)
    yield* queue.purgeImages.pipe(
      Effect.tap((purged) => (purged > 0 ? Effect.logInfo(`deleted ${purged} old image(s)`) : Effect.void)),
      Effect.repeat(Schedule.spaced(Duration.minutes(1))),
      Effect.forkScoped
    )
    yield* training.purge.pipe(
      Effect.tap((purged) =>
        purged > 0 ? Effect.logInfo(`deleted ${purged} moodboard and upload file(s)`) : Effect.void
      ),
      Effect.repeat(Schedule.spaced(Duration.minutes(1))),
      Effect.forkScoped
    )
  })
)
