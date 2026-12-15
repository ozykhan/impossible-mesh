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
  // What a job of each kind costs the account that submits it. For train
  // jobs, what each step costs.
  readonly prices: Readonly<Record<TaskKind, number>>
  // What an image job that renders with a LoRA costs, instead of the image
  // price.
  readonly loraImagePrice: number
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
  prices: { echo: 10, image: 50, search: 10, train: 15 },
  loraImagePrice: 80,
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
        search: yield* Config.schema(Credits, "SEARCH_PRICE").pipe(Config.withDefault(ledgerDefaults.prices.search)),
        train: yield* Config.schema(Credits, "TRAIN_STEP_PRICE").pipe(Config.withDefault(ledgerDefaults.prices.train))
      },
      loraImagePrice: yield* Config.schema(Credits, "LORA_IMAGE_PRICE").pipe(
        Config.withDefault(ledgerDefaults.loraImagePrice)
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

// An app that submits jobs for its own users, such as dream-study's Darkroom.
// The operator sets it up here instead of signing up for it, so it gets the
// credits the operator chooses and not starter credits.
export interface ClientAccount {
  // Names the account. Lowercase letters, digits and dashes.
  readonly name: string
  // The SHA-256 of the client's API key, as lowercase hex. The key itself is
  // never in the coordinator's settings; `bun run client-key` makes a pair.
  readonly apiKeySha256: string
  // All the credits granted to the client over its life. When this is more
  // than it has been granted so far, the difference is granted on start.
  readonly grant: number
}

// A whole number of credits, written out in digits.
const CreditsFromDigits = Schema.String.check(Schema.isPattern(/^\d{1,15}$/)).pipe(
  Schema.decodeTo(Schema.Int, SchemaTransformation.transform<number, string>({ decode: Number, encode: String }))
)

// "darkroom:<sha256 of the key>:1000000000": one client as
// NAME:KEY_SHA256:GRANT, several separated by commas.
export const ClientAccountsFromString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Array(Schema.Struct({ name: Schema.String, apiKeySha256: Schema.String, grant: Schema.String })),
    SchemaTransformation.transform<
      ReadonlyArray<{ readonly name: string; readonly apiKeySha256: string; readonly grant: string }>,
      string
    >({
      decode: (list) =>
        list
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry !== "")
          .map((entry) => {
            const [name = "", apiKeySha256 = "", grant = ""] = entry.split(":")
            return { name, apiKeySha256, grant }
          }),
      encode: (clients) => clients.map(({ name, apiKeySha256, grant }) => `${name}:${apiKeySha256}:${grant}`).join(",")
    })
  ),
  Schema.decodeTo(
    Schema.Array(
      Schema.Struct({
        name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/)),
        apiKeySha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
        grant: CreditsFromDigits
      })
    ).check(
      Schema.makeFilter((clients) =>
        new Set(clients.map((client) => client.name)).size === clients.length ? undefined : "client names must differ"
      )
    )
  )
)

export const ClientAccounts = Context.Reference<ReadonlyArray<ClientAccount>>(
  "@impossible-mesh/coordinator/ClientAccounts",
  { defaultValue: () => [] }
)

// The client accounts the operator set up, read from CLIENT_ACCOUNTS.
export const ClientAccountsFromEnv = Layer.effect(
  ClientAccounts,
  Config.schema(ClientAccountsFromString, "CLIENT_ACCOUNTS").pipe(Config.withDefault([]))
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

export interface VerificationSettings {
  // The share of client jobs, in percent, that another node runs again to
  // check the result.
  readonly rerunPercent: number
  // How many times a job may be run again when the results disagree. Two
  // means the original, a re-run and one more to break a tie.
  readonly maxReruns: number
  // What a node loses for each check it fails.
  readonly slashCredits: number
  // A node is banned when it has failed this many checks.
  readonly strikesToBan: number
  // How often an active node gets a canary.
  readonly canaryEvery: Duration.Duration
  // A canary or a re-run that no node takes in this time is dropped.
  readonly checkExpiry: Duration.Duration
  // How many of the 64 bits of their perceptual hashes two images may differ
  // in and still count as the same picture.
  readonly imageMatchBits: number
  // The share of the shorter of two search result lists, in percent, that the
  // other must also hold for the two to count as the same search.
  readonly searchMatchPercent: number
}

const verificationDefaults: VerificationSettings = {
  rerunPercent: 10,
  maxReruns: 2,
  slashCredits: 100,
  strikesToBan: 2,
  canaryEvery: Duration.hours(1),
  checkExpiry: Duration.hours(1),
  imageMatchBits: 16,
  searchMatchPercent: 50
}

export const VerificationSettings = Context.Reference<VerificationSettings>(
  "@impossible-mesh/coordinator/VerificationSettings",
  { defaultValue: () => verificationDefaults }
)

// A slash of nothing would let a job be refunded after its node was paid
// without costing the node anything, which the ledger refuses.
const PositiveCredits = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Bits = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 64 }))
const Minutes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

// The verification settings an operator can change, read from the environment.
export const VerificationSettingsFromEnv = Layer.effect(
  VerificationSettings,
  Effect.gen(function* () {
    const canaryMinutes = yield* Config.option(Config.schema(Minutes, "CANARY_EVERY_MINUTES"))
    return {
      ...verificationDefaults,
      rerunPercent: yield* Config.schema(Percent, "RERUN_PERCENT").pipe(
        Config.withDefault(verificationDefaults.rerunPercent)
      ),
      slashCredits: yield* Config.schema(PositiveCredits, "SLASH_CREDITS").pipe(
        Config.withDefault(verificationDefaults.slashCredits)
      ),
      canaryEvery: Option.match(canaryMinutes, {
        onNone: () => verificationDefaults.canaryEvery,
        onSome: (minutes) => Duration.minutes(minutes)
      }),
      imageMatchBits: yield* Config.schema(Bits, "IMAGE_MATCH_BITS").pipe(
        Config.withDefault(verificationDefaults.imageMatchBits)
      ),
      searchMatchPercent: yield* Config.schema(Percent, "SEARCH_MATCH_PERCENT").pipe(
        Config.withDefault(verificationDefaults.searchMatchPercent)
      )
    }
  })
)

export interface TrainSettings {
  // How long a node holds a train job without a heartbeat. Longer than other
  // jobs', so a busy machine that is slow to answer does not lose hours of
  // training.
  readonly leaseDuration: Duration.Duration
  // How long one step takes on the machine training is planned for (a Mac
  // mini M4 Pro, 24 GB, at 512 pixels, rank 16, 8-bit). A train job fails as
  // `timed_out` when it has run `timeFactor` times as long as its steps
  // should take, counted from when a node first took it.
  readonly secondsPerStep: number
  readonly timeFactor: number
  // A node must have this much memory free, in GB, to be given a train job.
  readonly minFreeMemoryGb: number
  // How long the links a node gets to download a train job's images, or to
  // upload its LoRA, work.
  readonly linkLifetime: Duration.Duration
  // How long a link a client gets to download a LoRA or a render works.
  readonly clientLinkLifetime: Duration.Duration
  // The images of a moodboard nobody trained on are deleted this long after
  // it was made.
  readonly moodboardRetention: Duration.Duration
  // The largest image a client may upload to a moodboard, before it is
  // scaled down.
  readonly maxUploadBytes: number
  // A render with the LoRA whose perceptual hash is within this many bits of
  // a moodboard image counts as a copy of it.
  readonly copyBits: number
  // A LoRA passes when the renders with it are at least this much more like
  // the held-out images than the renders without it (CLIP cosine similarity),
  // and lose at most `maxPromptLoss` of their likeness to their prompts.
  readonly minStyleGain: number
  readonly maxPromptLoss: number
}

const trainDefaults: TrainSettings = {
  leaseDuration: Duration.minutes(2),
  secondsPerStep: 8.3,
  timeFactor: 3,
  minFreeMemoryGb: 16,
  linkLifetime: Duration.hours(1),
  clientLinkLifetime: Duration.minutes(5),
  moodboardRetention: Duration.hours(24),
  maxUploadBytes: 14 * 1024 * 1024,
  copyBits: 10,
  minStyleGain: 0.01,
  maxPromptLoss: 0.03
}

export const TrainSettings = Context.Reference<TrainSettings>("@impossible-mesh/coordinator/TrainSettings", {
  defaultValue: () => trainDefaults
})

const Gigabytes = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

// The train settings an operator can change, read from the environment.
export const TrainSettingsFromEnv = Layer.effect(
  TrainSettings,
  Effect.gen(function* () {
    return {
      ...trainDefaults,
      minFreeMemoryGb: yield* Config.schema(Gigabytes, "TRAIN_MIN_FREE_GB").pipe(
        Config.withDefault(trainDefaults.minFreeMemoryGb)
      )
    }
  })
)
