import {
  Authorization,
  CurrentAccount,
  InvalidSignature,
  MeshApi,
  Signing,
  Unauthorized
} from "@impossible-mesh/protocol"
import { Clock, Duration, Effect, Layer, Option, Redacted, Schedule } from "effect"
import { Signature } from "effect/crypto"
import { HttpApiBuilder } from "effect/http-api"
import { JobQueue } from "./JobQueue.ts"
import { QueueSettings } from "./Settings.ts"

export const SystemHandlers = HttpApiBuilder.group(MeshApi, "system", (handlers) =>
  handlers.handleAll({
    health: () => Effect.succeed({ status: "ok" as const })
  })
)

export const AccountsHandlers = HttpApiBuilder.group(
  MeshApi,
  "accounts",
  Effect.fn(function* (handlers) {
    const queue = yield* JobQueue
    return handlers.handleAll({
      create: () => queue.createAccount
    })
  })
)

// Turns the bearer API key into the account it belongs to.
export const AuthorizationLive = Layer.effect(
  Authorization,
  Effect.gen(function* () {
    const queue = yield* JobQueue
    return Authorization.of({
      bearer: Effect.fn(function* (httpEffect, { credential }) {
        const account = yield* queue.authenticate(Redacted.value(credential))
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
      })
    })
  })
)

export const WorkersHandlers = HttpApiBuilder.group(
  MeshApi,
  "workers",
  Effect.fn(function* (handlers) {
    const queue = yield* JobQueue
    const signer = yield* Signature.Signature

    return handlers.handleAll({
      poll: Effect.fn(function* ({ payload }) {
        const settings = yield* QueueSettings
        const startedAt = yield* Clock.currentTimeMillis

        // The signed timestamp proves the caller holds the node's key, and the
        // skew limit stops an old signed request from being replayed.
        if (Math.abs(startedAt - payload.timestamp) > Duration.toMillis(settings.maxClockSkew)) {
          return yield* new InvalidSignature({ message: "The timestamp is too far from the coordinator's clock" })
        }
        const valid = yield* Signing.verify(
          payload.nodeId,
          payload.signature,
          Signing.pollMessage(payload.timestamp)
        ).pipe(Effect.provideService(Signature.Signature, signer))
        if (!valid) {
          return yield* new InvalidSignature({ message: "The poll is not signed by the node's key" })
        }

        yield* queue.seen(payload.nodeId, payload.capabilities)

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
        const leaseExpiresAt = yield* queue.heartbeat(payload.jobId, payload.leaseToken)
        return { leaseExpiresAt }
      }),
      result: ({ payload }) => queue.complete(payload.jobId, payload.leaseToken, payload.output, payload.signature)
    })
  })
)

// Every route the coordinator serves. Add the handler layer of each new API
// group here.
export const ApiRoutes = HttpApiBuilder.layer(MeshApi, {
  openapiPath: "/openapi.json"
}).pipe(
  Layer.provide([SystemHandlers, AccountsHandlers, JobsHandlers, WorkersHandlers]),
  Layer.provide(AuthorizationLive)
)

// Puts jobs whose lease ran out back in the queue, for as long as the
// coordinator runs.
export const Sweeper = Layer.effectDiscard(
  Effect.gen(function* () {
    const queue = yield* JobQueue
    const settings = yield* QueueSettings
    yield* queue.requeueExpired.pipe(
      Effect.tap(({ failed, requeued }) =>
        failed + requeued > 0
          ? Effect.logInfo(`leases expired: ${requeued} job(s) requeued, ${failed} failed`)
          : Effect.void
      ),
      Effect.repeat(Schedule.spaced(settings.sweepInterval)),
      Effect.forkScoped
    )
  })
)
