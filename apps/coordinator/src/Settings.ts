import { Credits, type TaskKind } from "@impossible-mesh/protocol"
import { Config, Context, Duration, Effect, Layer, Option, Schema } from "effect"

export interface QueueSettings {
  // How long a worker holds a job without a heartbeat before it goes back in
  // the queue.
  readonly leaseDuration: Duration.Duration
  // How many times a job may be leased before it is marked failed.
  readonly maxAttempts: number
  // The longest a poll is held open waiting for a job.
  readonly maxPollWait: Duration.Duration
  // How often a held poll looks at the queue again.
  readonly pollInterval: Duration.Duration
  // How often expired leases are swept back into the queue.
  readonly sweepInterval: Duration.Duration
  // How far a worker's clock may be from the coordinator's on a signed poll.
  readonly maxClockSkew: Duration.Duration
}

export const QueueSettings = Context.Reference<QueueSettings>("@impossible-mesh/coordinator/QueueSettings", {
  defaultValue: () => ({
    leaseDuration: Duration.seconds(30),
    maxAttempts: 3,
    maxPollWait: Duration.seconds(25),
    pollInterval: Duration.seconds(1),
    sweepInterval: Duration.seconds(5),
    maxClockSkew: Duration.minutes(1)
  })
})

export interface LedgerSettings {
  // The credits a new account starts with.
  readonly starterCredits: number
  // What a job of each kind costs the account that submits it.
  readonly prices: Readonly<Record<TaskKind, number>>
  // The share of each price the network keeps, in percent, rounded down to a
  // whole credit. The node that ran the job gets the rest.
  readonly feePercent: number
  // Sign-ups are counted over this long.
  readonly signUpWindow: Duration.Duration
  // How many accounts one address may make in that time. An address is one
  // IPv4 address or one IPv6 /64.
  readonly signUpsPerAddress: number
  // How many accounts may be made in that time by everyone together. This
  // caps the starter credits handed out, however many addresses ask.
  readonly signUpsInTotal: number
  // The request header that holds the caller's address, when the coordinator
  // sits behind a proxy that sets it. Without it the address of the
  // connection is used, which behind a proxy is the proxy's own.
  readonly clientAddressHeader: Option.Option<string>
}

const ledgerDefaults: LedgerSettings = {
  starterCredits: 1000,
  prices: { echo: 10 },
  feePercent: 10,
  signUpWindow: Duration.hours(24),
  signUpsPerAddress: 5,
  signUpsInTotal: 100,
  clientAddressHeader: Option.none()
}

export const LedgerSettings = Context.Reference<LedgerSettings>("@impossible-mesh/coordinator/LedgerSettings", {
  defaultValue: () => ledgerDefaults
})

const Percent = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

// The ledger settings an operator can change, read from the environment.
export const LedgerSettingsFromEnv = Layer.effect(
  LedgerSettings,
  Effect.gen(function* () {
    const header = yield* Config.option(Config.NonEmptyString("CLIENT_IP_HEADER"))
    return {
      ...ledgerDefaults,
      starterCredits: yield* Config.schema(Credits, "STARTER_CREDITS").pipe(
        Config.withDefault(ledgerDefaults.starterCredits)
      ),
      feePercent: yield* Config.schema(Percent, "FEE_PERCENT").pipe(Config.withDefault(ledgerDefaults.feePercent)),
      signUpsPerAddress: yield* Config.schema(Count, "SIGNUPS_PER_ADDRESS_PER_DAY").pipe(
        Config.withDefault(ledgerDefaults.signUpsPerAddress)
      ),
      signUpsInTotal: yield* Config.schema(Count, "SIGNUPS_PER_DAY").pipe(
        Config.withDefault(ledgerDefaults.signUpsInTotal)
      ),
      clientAddressHeader: Option.map(header, (name) => name.toLowerCase())
    }
  })
)
