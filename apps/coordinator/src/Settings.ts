import { Credits, ImageSize, type TaskKind } from "@impossible-mesh/protocol"
import { Config, Context, Duration, Effect, Layer, Option, Schema, SchemaTransformation } from "effect"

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
  // A node counts as online for this long after it last polled or sent a
  // heartbeat.
  readonly onlineWindow: Duration.Duration
}

export const QueueSettings = Context.Reference<QueueSettings>("@impossible-mesh/coordinator/QueueSettings", {
  defaultValue: () => ({
    leaseDuration: Duration.seconds(30),
    maxAttempts: 3,
    maxPollWait: Duration.seconds(25),
    pollInterval: Duration.seconds(1),
    sweepInterval: Duration.seconds(5),
    maxClockSkew: Duration.minutes(1),
    onlineWindow: Duration.minutes(1)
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
  prices: { echo: 10, image: 50, search: 10 },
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
      prices: {
        ...ledgerDefaults.prices,
        image: yield* Config.schema(Credits, "IMAGE_PRICE").pipe(Config.withDefault(ledgerDefaults.prices.image)),
        search: yield* Config.schema(Credits, "SEARCH_PRICE").pipe(Config.withDefault(ledgerDefaults.prices.search))
      },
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

export interface ImageSettings {
  // The sizes an image job may ask for. Anything else is refused before it is
  // queued, with this list.
  readonly sizes: ReadonlyArray<ImageSize>
  // How long an image is kept after its job is done. The client is expected to
  // copy it before then.
  readonly retention: Duration.Duration
  // The largest image a node may hand in.
  readonly maxBytes: number
  // How long a download link to an image in the bucket works.
  readonly linkLifetime: Duration.Duration
}

const imageDefaults: ImageSettings = {
  // About one megapixel each: square, portrait and landscape at 3:4 and 9:16.
  sizes: [
    { width: 1024, height: 1024 },
    { width: 896, height: 1152 },
    { width: 1152, height: 896 },
    { width: 768, height: 1344 },
    { width: 1344, height: 768 }
  ],
  retention: Duration.hours(24),
  maxBytes: 12 * 1024 * 1024,
  linkLifetime: Duration.minutes(5)
}

export const ImageSettings = Context.Reference<ImageSettings>("@impossible-mesh/coordinator/ImageSettings", {
  defaultValue: () => imageDefaults
})

// "1024x1024,896x1152": sizes as WIDTHxHEIGHT, separated by commas.
const SizesFromString = Schema.String.check(Schema.isPattern(/^\d+x\d+(,\d+x\d+)*$/)).pipe(
  Schema.decodeTo(
    Schema.Array(Schema.Struct({ width: Schema.Finite, height: Schema.Finite })),
    SchemaTransformation.transform<ReadonlyArray<{ readonly width: number; readonly height: number }>, string>({
      decode: (list) =>
        list.split(",").map((entry) => {
          const [width = 0, height = 0] = entry.split("x").map(Number)
          return { width, height }
        }),
      encode: (sizes) => sizes.map(({ width, height }) => `${width}x${height}`).join(",")
    })
  ),
  Schema.decodeTo(Schema.Array(ImageSize).check(Schema.isMinLength(1)))
)

// The image settings an operator can change, read from the environment.
export const ImageSettingsFromEnv = Layer.effect(
  ImageSettings,
  Effect.gen(function* () {
    return {
      ...imageDefaults,
      sizes: yield* Config.schema(SizesFromString, "IMAGE_SIZES").pipe(Config.withDefault(imageDefaults.sizes))
    }
  })
)
