import {
  type AccountId,
  type AddMoodboardImage,
  type AssignedFile,
  type CreateMoodboard,
  type ImageInput,
  ImageHeader,
  JobId,
  JobRefused,
  JobInput,
  LeaseLost,
  type LeaseToken,
  Lora,
  LoraDefaultScale,
  LoraNotFound,
  LoraScore,
  LoraVerdict,
  Moodboard,
  MoodboardHeldOut,
  MoodboardId,
  MoodboardImage,
  MoodboardImageSide,
  MoodboardMaxImages,
  MoodboardMinImages,
  MoodboardNotFound,
  MoodboardRefused,
  MoodboardStatus,
  Safetensors,
  Sha256Hex,
  TrainDefaultSteps,
  TrainMaxSteps,
  TrainMinSteps,
  type TrainInput,
  type TrainOutput,
  FileNotFound,
  type UploadLink,
  type UploadLinkRequest
} from "@impossible-mesh/protocol"
import { Context, DateTime, Duration, Effect, Layer, Option, Schema } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { SqlClient } from "effect/sql"
import { FileStore } from "./FileStore.ts"
import { hashDistance, perceptualHash } from "./Fingerprint.ts"
import { TrainSettings } from "./Settings.ts"

// How a stored file is handed to a client: its bytes, or a short-lived link.
export type StoredFile =
  { readonly _tag: "Bytes"; readonly bytes: Uint8Array } | { readonly _tag: "Link"; readonly url: string }

// When the coordinator keeps files itself, a node uploads a LoRA in slices
// this big, to stay under the request size limit.
export const uploadPartBytes = 8 * 1024 * 1024

const moodboardKey = (id: MoodboardId, n: number) => `moodboards/${id}/${n}`
const loraKey = (id: JobId) => `loras/${id}.safetensors`
const renderKey = (id: JobId, n: number) => `renders/${id}/${n}`
const partKey = (id: JobId, part: number) => `uploads/${id}/${part}`

const extensionOf = (mime: string) => (mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg")

// What a node calls a moodboard image: "07.jpg".
const fileName = (n: number, mime: string) => `${String(n).padStart(2, "0")}.${extensionOf(mime)}`

// The caption a moodboard image is trained with.
export const captionFor = (caption: string | null, trigger: string) =>
  caption === null ? `an image in the style of ${trigger}` : `${caption}, in the style of ${trigger}`

// The same seed always holds out the same images.
const shuffled = <A>(items: ReadonlyArray<A>, seed: number): Array<A> => {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j]!, copy[i]!]
  }
  return copy
}

// Rounds the steps asked for to whole passes over the training images, within
// the limits.
export const roundSteps = (requested: number, images: number): number => {
  let epochs = Math.max(1, Math.round(requested / images))
  while (epochs > 1 && epochs * images > TrainMaxSteps) epochs -= 1
  while (epochs * images < TrainMinSteps) epochs += 1
  return epochs * images
}

const MoodboardRow = Schema.Struct({
  id: MoodboardId,
  name: Schema.NullOr(Schema.String),
  created_at: Schema.DateTimeUtcFromDate,
  images_deleted_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  job_status: Schema.NullOr(Schema.String)
})

const ImageRow = Schema.Struct({
  n: Schema.Int,
  sha256: Sha256Hex,
  mime: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
  bytes: Schema.Int,
  caption: Schema.NullOr(Schema.String),
  phash: Schema.String
})
type ImageRow = typeof ImageRow.Type

const LoraRow = Schema.Struct({
  id: JobId,
  moodboard_id: MoodboardId,
  trigger: Schema.String,
  base_model: Schema.String,
  sha256: Sha256Hex,
  bytes: Schema.Int,
  rank: Schema.Int,
  steps: Schema.Int,
  images: Schema.Int,
  score: Schema.NullOr(LoraScore),
  nearest_board_bits: Schema.NullOr(Schema.Int),
  verdict: LoraVerdict,
  verdict_detail: Schema.String,
  renders: Schema.Array(Schema.Struct({ n: Schema.Int, prompt: Schema.String, lora: Schema.Boolean })),
  created_at: Schema.DateTimeUtcFromDate
})

const decodeMoodboardRows = Schema.decodeUnknownEffect(Schema.Array(MoodboardRow))
const decodeImageRows = Schema.decodeUnknownEffect(Schema.Array(ImageRow))
const decodeLoraRows = Schema.decodeUnknownEffect(Schema.Array(LoraRow))

const toLora = (row: typeof LoraRow.Type): Lora => ({
  id: row.id,
  moodboard: row.moodboard_id,
  trigger: row.trigger,
  baseModel: row.base_model,
  sha256: row.sha256,
  bytes: row.bytes,
  rank: row.rank,
  steps: row.steps,
  images: row.images,
  rights: "own",
  score: row.score,
  nearestBoardBits: row.nearest_board_bits,
  verdict: row.verdict,
  verdictDetail: row.verdict_detail,
  renders: row.renders,
  createdAt: row.created_at
})

// A train job's result that passed the checks, ready to be saved as a LoRA.
export interface CheckedLora {
  readonly rank: number
  readonly images: number
  readonly nearestBoardBits: number | null
  readonly verdict: LoraVerdict
  readonly verdictDetail: string
}

// What the coordinator makes of a LoRA's score.
export const verdictOf = (
  score: LoraScore | null,
  nearestBoardBits: number | null,
  settings: Pick<TrainSettings, "copyBits" | "minStyleGain" | "maxPromptLoss">
): { readonly verdict: LoraVerdict; readonly detail: string } => {
  const copy =
    nearestBoardBits !== null && nearestBoardBits <= settings.copyBits
      ? `A render with the LoRA is a near copy of a moodboard image (${nearestBoardBits} of 64 bits apart, ${settings.copyBits} or fewer counts as a copy)`
      : undefined
  if (score === null) {
    return { verdict: "unscored", detail: copy ?? "The node could not measure the LoRA's style" }
  }
  const gain = score.styleWith - score.styleWithout
  const loss = score.promptWithout - score.promptWith
  const style = `style ${gain >= 0 ? "+" : ""}${gain.toFixed(3)} towards the held-out images`
  const prompt = `prompt likeness ${loss <= 0 ? "+" : "-"}${Math.abs(loss).toFixed(3)}`
  const problems = [
    ...(copy === undefined ? [] : [copy]),
    ...(gain < settings.minStyleGain ? [`it barely moves the style (${style}, ${settings.minStyleGain} needed)`] : []),
    ...(loss > settings.maxPromptLoss
      ? [`it drowns the prompts (${prompt}, at most -${settings.maxPromptLoss} allowed)`]
      : [])
  ]
  return problems.length === 0
    ? { verdict: "passed", detail: `The LoRA learned the style: ${style}, ${prompt}` }
    : { verdict: "low", detail: `The LoRA scored low: ${problems.join("; ")}` }
}

// The train lane: moodboards, the files train jobs and LoRA renders need, the
// LoRA a train job delivers, and the checks on it.
export class Training extends Context.Service<
  Training,
  {
    createMoodboard(accountId: AccountId, request: CreateMoodboard): Effect.Effect<Moodboard>
    addImage(
      accountId: AccountId,
      id: MoodboardId,
      request: AddMoodboardImage
    ): Effect.Effect<MoodboardImage, MoodboardNotFound | MoodboardRefused>
    moodboard(accountId: AccountId, id: MoodboardId): Effect.Effect<Moodboard, MoodboardNotFound>
    // Check a train job before it is queued, and fill in its steps, trigger
    // and seed.
    prepareTrain(accountId: AccountId, input: TrainInput): Effect.Effect<TrainInput, JobRefused>
    // Claim the moodboard for the job. Call it in the transaction that queues
    // the job.
    claimMoodboard(moodboard: MoodboardId, jobId: JobId): Effect.Effect<void, JobRefused>
    // Check an image job that names a LoRA, and fill in its trigger and scale.
    prepareLoraImage(accountId: AccountId, input: ImageInput): Effect.Effect<ImageInput, JobRefused>
    // The files a leased job needs.
    filesFor(jobId: JobId, input: JobInput): Effect.Effect<ReadonlyArray<AssignedFile>>
    // A file the leased job needs, for a node that fetches it through the
    // coordinator.
    file(jobId: JobId, leaseToken: LeaseToken, name: string): Effect.Effect<Uint8Array, LeaseLost | FileNotFound>
    uploadLink(request: UploadLinkRequest): Effect.Effect<UploadLink, LeaseLost>
    uploadPart(jobId: JobId, leaseToken: LeaseToken, part: number, bytes: Uint8Array): Effect.Effect<void, LeaseLost>
    // Check a train job's result: the uploaded LoRA file and the renders.
    // Returns what is wrong with it, or what to save.
    checkResult(
      jobId: JobId,
      input: TrainInput,
      output: TrainOutput,
      renders: ReadonlyArray<Uint8Array>
    ): Effect.Effect<CheckedLora | string>
    // Save the LoRA. Call it in the transaction that completes the job.
    saveLora(jobId: JobId, input: TrainInput, output: TrainOutput, checked: CheckedLora): Effect.Effect<void>
    loras(accountId: AccountId): Effect.Effect<ReadonlyArray<Lora>>
    lora(accountId: AccountId, id: JobId): Effect.Effect<Lora, LoraNotFound>
    deleteLora(accountId: AccountId, id: JobId): Effect.Effect<void, LoraNotFound>
    loraFile(accountId: AccountId, id: JobId): Effect.Effect<StoredFile, LoraNotFound>
    loraRender(
      accountId: AccountId,
      id: JobId,
      n: number
    ): Effect.Effect<StoredFile & { readonly mime: string }, LoraNotFound>
    // Delete moodboard images that are no longer needed, and what is left of
    // uploads whose job ended.
    readonly purge: Effect.Effect<number>
  }
>()("@impossible-mesh/coordinator/Training") {
  static readonly layer = Layer.effect(
    Training,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const store = yield* FileStore
      const digest = yield* Digest.Digest
      const random = yield* SecureRandom.SecureRandom

      const selectMoodboard = (accountId: AccountId, id: MoodboardId) =>
        sql`
          SELECT m.id, m.name, m.created_at, m.images_deleted_at, j.status AS job_status
          FROM moodboards m LEFT JOIN jobs j ON j.id = m.job_id
          WHERE m.id = ${id} AND m.account_id = ${accountId}
        `.pipe(
          Effect.flatMap(decodeMoodboardRows),
          Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
          Effect.orDie
        )

      const imagesOf = (id: MoodboardId) =>
        sql`
          SELECT n, sha256, mime, width, height, bytes, caption, phash
          FROM moodboard_images WHERE moodboard_id = ${id} ORDER BY n
        `.pipe(Effect.flatMap(decodeImageRows), Effect.orDie)

      const statusOf = (row: typeof MoodboardRow.Type): MoodboardStatus =>
        row.job_status === "done"
          ? "trained"
          : row.images_deleted_at !== null
            ? "deleted"
            : row.job_status === "queued" || row.job_status === "leased"
              ? "training"
              : "open"

      const toImage = (row: ImageRow): MoodboardImage => ({
        index: row.n,
        sha256: row.sha256,
        width: row.width,
        height: row.height,
        bytes: row.bytes,
        caption: row.caption
      })

      const moodboard = Effect.fn("Training.moodboard")(function* (accountId: AccountId, id: MoodboardId) {
        const row = yield* selectMoodboard(accountId, id)
        if (Option.isNone(row)) {
          return yield* new MoodboardNotFound({ id })
        }
        const images = yield* imagesOf(id)
        return {
          id,
          name: row.value.name,
          rights: "own" as const,
          status: statusOf(row.value),
          images: images.map(toImage),
          createdAt: row.value.created_at
        }
      })

      const createMoodboard = Effect.fn("Training.createMoodboard")(function* (
        accountId: AccountId,
        request: CreateMoodboard
      ) {
        const id = (yield* random.uuidV4()) as MoodboardId
        const now = DateTime.toDate(yield* DateTime.now)
        yield* sql`
          INSERT INTO moodboards (id, account_id, name, rights, created_at)
          VALUES (${id}, ${accountId}, ${request.name ?? null}, ${request.rights}, ${now})
        `.pipe(Effect.orDie)
        return yield* moodboard(accountId, id).pipe(Effect.orDie)
      })

      // Decode the upload, turn it upright, scale it down to the largest side
      // the coordinator keeps and encode it again, which drops its metadata
      // (camera, place, time).
      const normalise = (bytes: Uint8Array) =>
        Effect.tryPromise({
          try: async () => {
            const source = new Bun.Image(bytes, { maxPixels: 64_000_000 })
            const { format } = await source.metadata()
            const resized = source.resize(MoodboardImageSide, MoodboardImageSide, {
              fit: "inside",
              withoutEnlargement: true,
              filter: "lanczos3"
            })
            const png = format === "png" || format === "webp"
            const out = await (png ? resized.png() : resized.jpeg({ quality: 92 })).bytes()
            const { width, height } = await new Bun.Image(out).metadata()
            return { bytes: out, mime: png ? "image/png" : "image/jpeg", width, height }
          },
          catch: (error) =>
            new MoodboardRefused({
              message: `The image could not be read: ${(error as Error).message ?? String(error)}`
            })
        })

      const addImage = Effect.fn("Training.addImage")(function* (
        accountId: AccountId,
        id: MoodboardId,
        request: AddMoodboardImage
      ) {
        const settings = yield* TrainSettings
        const row = yield* selectMoodboard(accountId, id)
        if (Option.isNone(row)) {
          return yield* new MoodboardNotFound({ id })
        }
        const status = statusOf(row.value)
        if (status !== "open") {
          return yield* new MoodboardRefused({ message: `The moodboard is ${status}, so no images can be added` })
        }
        if (request.image.length > settings.maxUploadBytes) {
          return yield* new MoodboardRefused({
            message: `The image is ${request.image.length} bytes, more than the ${settings.maxUploadBytes} allowed. Scale it down first`
          })
        }
        const image = yield* normalise(request.image)
        const phash = yield* perceptualHash(image.bytes).pipe(
          Effect.mapError((error) => new MoodboardRefused({ message: error.message }))
        )
        const sha256 = yield* digest.digestHex(Digest.sha256, image.bytes)
        const caption = request.caption?.trim() || null
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              // One upload at a time per moodboard, so two cannot take the
              // same number or pass the limit together.
              yield* sql`SELECT id FROM moodboards WHERE id = ${id} FOR UPDATE`
              const rows = yield* sql<{ count: number; taken: boolean }>`
                SELECT count(*)::int AS count, COALESCE(bool_or(sha256 = ${sha256}), false) AS taken
                FROM moodboard_images WHERE moodboard_id = ${id}
              `
              const count = rows[0]?.count ?? 0
              if (rows[0]?.taken === true) {
                return yield* new MoodboardRefused({ message: "The moodboard already has this image" })
              }
              if (count >= MoodboardMaxImages) {
                return yield* new MoodboardRefused({
                  message: `The moodboard is full: it holds at most ${MoodboardMaxImages} images`
                })
              }
              yield* store.put(moodboardKey(id, count), image.bytes, image.mime).pipe(Effect.orDie)
              yield* sql`
                INSERT INTO moodboard_images (moodboard_id, n, sha256, mime, width, height, bytes, caption, phash)
                VALUES (${id}, ${count}, ${sha256}, ${image.mime}, ${image.width}, ${image.height},
                  ${image.bytes.length}, ${caption}, ${phash})
              `
              return {
                index: count,
                sha256,
                width: image.width,
                height: image.height,
                bytes: image.bytes.length,
                caption
              } satisfies MoodboardImage
            })
          )
          .pipe(Effect.catchTag("SqlError", Effect.die))
      })

      // A word for the LoRA to answer to that is not a real one: "msh" and
      // six random letters.
      const newTrigger = Effect.gen(function* () {
        const bytes = yield* random.randomBytes(6)
        return `msh${Array.from(bytes, (byte) => String.fromCharCode(97 + (byte % 26))).join("")}`
      })

      const prepareTrain = Effect.fn("Training.prepareTrain")(function* (accountId: AccountId, input: TrainInput) {
        const row = yield* selectMoodboard(accountId, input.moodboard)
        if (Option.isNone(row)) {
          return yield* new JobRefused({ message: `There is no moodboard ${input.moodboard}` })
        }
        const status = statusOf(row.value)
        if (status !== "open") {
          return yield* new JobRefused({ message: `The moodboard is ${status}, so it cannot be trained on` })
        }
        const images = yield* imagesOf(input.moodboard)
        if (images.length < MoodboardMinImages) {
          return yield* new JobRefused({
            message: `The moodboard has ${images.length} images. Training needs at least ${MoodboardMinImages}`
          })
        }
        let trigger = input.trigger
        if (trigger !== undefined) {
          const taken = yield* sql`SELECT 1 FROM loras WHERE trigger = ${trigger}`.pipe(Effect.orDie)
          if (taken.length > 0) {
            return yield* new JobRefused({ message: `Another LoRA already answers to "${trigger}"` })
          }
        } else {
          trigger = yield* newTrigger
        }
        let seed = input.seed
        if (seed === undefined) {
          const bytes = yield* random.randomBytes(4)
          seed = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0)
        }
        const steps = roundSteps(input.steps ?? TrainDefaultSteps, images.length - MoodboardHeldOut)
        return { ...input, steps, trigger, seed }
      })

      const claimMoodboard = Effect.fn("Training.claimMoodboard")(function* (moodboard: MoodboardId, jobId: JobId) {
        const rows = yield* sql`
          UPDATE moodboards SET job_id = ${jobId}
          WHERE id = ${moodboard} AND images_deleted_at IS NULL
            AND (job_id IS NULL OR (SELECT status FROM jobs WHERE jobs.id = moodboards.job_id) = 'failed')
          RETURNING id
        `.pipe(Effect.orDie)
        if (rows.length === 0) {
          return yield* new JobRefused({ message: "Another train job is already using the moodboard" })
        }
      })

      const prepareLoraImage = Effect.fn("Training.prepareLoraImage")(function* (
        accountId: AccountId,
        input: ImageInput
      ) {
        if (input.lora === undefined) {
          return input
        }
        const rows = yield* sql<{ trigger: string }>`
          SELECT trigger FROM loras WHERE id = ${input.lora.id} AND account_id = ${accountId} AND deleted_at IS NULL
        `.pipe(Effect.orDie)
        if (rows[0] === undefined) {
          return yield* new JobRefused({ message: `The account has no LoRA ${input.lora.id}` })
        }
        return {
          ...input,
          lora: { id: input.lora.id, scale: input.lora.scale ?? LoraDefaultScale, trigger: rows[0].trigger }
        }
      })

      // Where a node gets a file: a link into the bucket, or a path on the
      // coordinator.
      const linkTo = (jobId: JobId, key: string, name: string) =>
        Effect.gen(function* () {
          const settings = yield* TrainSettings
          const link = yield* store.downloadLink(key, settings.linkLifetime)
          return Option.getOrElse(link, () => `/workers/files/${jobId}/${name}`)
        })

      // The moodboard images of a train job, each with its file name and
      // whether it is trained on or held out.
      const boardOf = Effect.fnUntraced(function* (input: TrainInput) {
        const images = yield* imagesOf(input.moodboard)
        const held = new Set(
          shuffled(
            images.map((image) => image.n),
            input.seed ?? 0
          ).slice(0, MoodboardHeldOut)
        )
        return images.map((image) => ({ image, name: fileName(image.n, image.mime), heldOut: held.has(image.n) }))
      })

      const filesFor = Effect.fn("Training.filesFor")(function* (jobId: JobId, input: JobInput) {
        if (input.task === "train") {
          const board = yield* boardOf(input)
          const files: Array<AssignedFile> = []
          for (const { heldOut, image, name } of board) {
            files.push({
              name,
              role: heldOut ? "heldout" : "train",
              ...(heldOut ? {} : { caption: captionFor(image.caption, input.trigger ?? "") }),
              sha256: image.sha256,
              bytes: image.bytes,
              url: yield* linkTo(jobId, moodboardKey(input.moodboard, image.n), name)
            })
          }
          return files
        }
        if (input.task === "image" && input.lora !== undefined) {
          const rows = yield* sql<{ sha256: string; bytes: string | number }>`
            SELECT sha256, bytes FROM loras WHERE id = ${input.lora.id}
          `.pipe(Effect.orDie)
          const row = rows[0]
          if (row === undefined) {
            return []
          }
          const name = `${input.lora.id}.safetensors`
          return [
            {
              name,
              role: "lora" as const,
              sha256: row.sha256,
              bytes: Number(row.bytes),
              url: yield* linkTo(jobId, loraKey(input.lora.id), name)
            }
          ]
        }
        return []
      })

      // The input of the job, if the lease is the caller's.
      const leasedInput = (jobId: JobId, leaseToken: LeaseToken) =>
        sql<{ input: unknown }>`
          SELECT input FROM jobs WHERE id = ${jobId} AND status = 'leased' AND lease_token = ${leaseToken}
        `.pipe(
          Effect.orDie,
          Effect.flatMap((rows) =>
            rows[0] === undefined
              ? Effect.fail(new LeaseLost({ jobId }))
              : Schema.decodeUnknownEffect(JobInput)(rows[0].input).pipe(Effect.orDie)
          )
        )

      const file = Effect.fn("Training.file")(function* (jobId: JobId, leaseToken: LeaseToken, name: string) {
        const input = yield* leasedInput(jobId, leaseToken)
        const missing = new FileNotFound({ message: `The job needs no file called ${name}` })
        let key: string | undefined
        if (input.task === "train") {
          const board = yield* boardOf(input)
          const entry = board.find((item) => item.name === name)
          key = entry === undefined ? undefined : moodboardKey(input.moodboard, entry.image.n)
        } else if (input.task === "image" && input.lora !== undefined && name === `${input.lora.id}.safetensors`) {
          key = loraKey(input.lora.id)
        }
        if (key === undefined) {
          return yield* missing
        }
        return yield* store
          .read(key)
          .pipe(Effect.catchTag("FileStoreError", (error) => Effect.fail(new FileNotFound({ message: error.message }))))
      })

      const uploadLink = Effect.fn("Training.uploadLink")(function* (request: UploadLinkRequest) {
        const settings = yield* TrainSettings
        const input = yield* leasedInput(request.jobId, request.leaseToken)
        if (input.task !== "train") {
          return yield* new LeaseLost({ jobId: request.jobId })
        }
        const now = DateTime.toDate(yield* DateTime.now)
        yield* sql`
          INSERT INTO uploads (job_id, bytes, created_at) VALUES (${request.jobId}, ${request.bytes}, ${now})
          ON CONFLICT (job_id) DO UPDATE SET bytes = GREATEST(uploads.bytes, EXCLUDED.bytes)
        `.pipe(Effect.orDie)
        const link = yield* store.uploadLink(loraKey(request.jobId), settings.linkLifetime)
        if (Option.isSome(link)) {
          return { parts: [{ url: link.value, offset: 0, length: request.bytes }] }
        }
        const parts: Array<UploadLink["parts"][number]> = []
        for (let offset = 0, part = 0; offset < request.bytes; offset += uploadPartBytes, part++) {
          parts.push({
            url: `/workers/uploads/${request.jobId}/${part}`,
            offset,
            length: Math.min(uploadPartBytes, request.bytes - offset)
          })
        }
        return { parts }
      })

      const uploadPart = Effect.fn("Training.uploadPart")(function* (
        jobId: JobId,
        leaseToken: LeaseToken,
        part: number,
        bytes: Uint8Array
      ) {
        const input = yield* leasedInput(jobId, leaseToken)
        if (input.task !== "train" || part < 0 || part > 1_000) {
          return yield* new LeaseLost({ jobId })
        }
        yield* store.put(partKey(jobId, part), bytes, "application/octet-stream").pipe(Effect.orDie)
      })

      // The LoRA file as uploaded. A coordinator without a bucket puts the
      // slices together.
      const uploadedLora = Effect.fnUntraced(function* (jobId: JobId) {
        if (store.inBucket) {
          if (!(yield* store.exists(loraKey(jobId)))) {
            return undefined
          }
          return yield* store.read(loraKey(jobId))
        }
        const parts: Array<Uint8Array> = []
        while (yield* store.exists(partKey(jobId, parts.length))) {
          parts.push(yield* store.read(partKey(jobId, parts.length)))
        }
        if (parts.length === 0) {
          return undefined
        }
        const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
        let at = 0
        for (const part of parts) {
          whole.set(part, at)
          at += part.length
        }
        return whole
      })

      const checkResult = Effect.fn("Training.checkResult")(
        function* (jobId: JobId, input: TrainInput, output: TrainOutput, renders: ReadonlyArray<Uint8Array>) {
          const settings = yield* TrainSettings
          if (output.trigger !== input.trigger) {
            return `The LoRA answers to ${output.trigger}, but the job asked for ${input.trigger}`
          }
          if (output.steps !== input.steps) {
            return `The LoRA was trained for ${output.steps} steps, but the job asked for ${input.steps}`
          }
          if (output.seed !== input.seed) {
            return `The LoRA was trained with seed ${output.seed}, but the job asked for ${input.seed}`
          }

          // The LoRA file the node uploaded must be the one it signed for.
          const lora = yield* uploadedLora(jobId)
          if (lora === undefined) {
            return "The LoRA file was not uploaded"
          }
          if (lora.length !== output.lora.bytes) {
            return `The LoRA file is ${lora.length} bytes, not the ${output.lora.bytes} the output says`
          }
          if ((yield* digest.digestHex(Digest.sha256, lora)) !== output.lora.sha256) {
            return "The LoRA file's SHA-256 is not the one in the output"
          }
          const facts = Safetensors.checkLora(lora)
          if (typeof facts === "string") {
            return facts
          }
          if (facts.rank !== output.lora.rank) {
            return `The LoRA has rank ${facts.rank}, not the ${output.lora.rank} the output says`
          }

          // The renders must be the ones the output lists.
          if (renders.length !== output.renders.length) {
            return `The result has ${renders.length} renders, but the output lists ${output.renders.length}`
          }
          const board = yield* imagesOf(input.moodboard)
          let nearest: number | null = null
          for (const [n, bytes] of renders.entries()) {
            const render = output.renders[n]!
            const header = ImageHeader.read(bytes)
            if (
              header === undefined ||
              header.mime !== render.mime ||
              header.width !== render.width ||
              header.height !== render.height ||
              bytes.length !== render.bytes ||
              (yield* digest.digestHex(Digest.sha256, bytes)) !== render.sha256
            ) {
              return `Render ${n} is not the image the output describes`
            }
            if (ImageHeader.looksBlank(header, bytes.length)) {
              return `Render ${n} is blank`
            }
            // A render with the LoRA that looks just like a moodboard image
            // means the LoRA copies instead of styling.
            if (render.lora) {
              const phash = yield* perceptualHash(bytes).pipe(Effect.result)
              if (phash._tag === "Failure") {
                return `Render ${n} could not be decoded`
              }
              for (const image of board) {
                const bits = hashDistance(phash.success, image.phash)
                nearest = nearest === null ? bits : Math.min(nearest, bits)
              }
            }
          }

          // Keep the file and the renders.
          if (!store.inBucket) {
            yield* store.put(loraKey(jobId), lora, "application/octet-stream")
          }
          for (const [n, bytes] of renders.entries()) {
            yield* store.put(renderKey(jobId, n), bytes, output.renders[n]!.mime)
          }
          const { detail, verdict } = verdictOf(output.score, nearest, settings)
          return {
            rank: facts.rank,
            images: board.length - MoodboardHeldOut,
            nearestBoardBits: nearest,
            verdict,
            verdictDetail:
              facts.untrainedLayers > 0
                ? `${detail}. ${facts.untrainedLayers} of ${facts.layers} layers were left untrained`
                : detail
          } satisfies CheckedLora
        },
        Effect.catchTag("FileStoreError", (error) => Effect.die(error))
      )

      const saveLora = Effect.fn("Training.saveLora")(function* (
        jobId: JobId,
        input: TrainInput,
        output: TrainOutput,
        checked: CheckedLora
      ) {
        const now = DateTime.toDate(yield* DateTime.now)
        const renders = output.renders.map((render, n) => ({ n, prompt: render.prompt, lora: render.lora }))
        yield* sql`
          INSERT INTO loras (
            id, account_id, moodboard_id, trigger, base_model, sha256, bytes, rank, steps, images, rights,
            score, nearest_board_bits, verdict, verdict_detail, renders, created_at
          )
          SELECT ${jobId}, account_id, ${input.moodboard}, ${output.trigger}, ${output.baseModel},
            ${output.lora.sha256}, ${output.lora.bytes}, ${checked.rank}, ${output.steps}, ${checked.images}, 'own',
            ${output.score === null ? null : JSON.stringify(output.score)}::jsonb, ${checked.nearestBoardBits},
            ${checked.verdict}, ${checked.verdictDetail}, ${JSON.stringify(renders)}::jsonb, ${now}
          FROM jobs WHERE id = ${jobId}
        `.pipe(Effect.orDie)
      })

      const selectLoras = (accountId: AccountId, id: Option.Option<JobId>) =>
        sql`
          SELECT * FROM loras
          WHERE account_id = ${accountId} AND deleted_at IS NULL
            ${Option.isSome(id) ? sql`AND id = ${id.value}` : sql``}
          ORDER BY created_at DESC, id
        `.pipe(Effect.flatMap(decodeLoraRows), Effect.orDie)

      const loras = Effect.fn("Training.loras")(function* (accountId: AccountId) {
        return (yield* selectLoras(accountId, Option.none())).map(toLora)
      })

      const lora = Effect.fn("Training.lora")(function* (accountId: AccountId, id: JobId) {
        const row = (yield* selectLoras(accountId, Option.some(id)))[0]
        if (row === undefined) {
          return yield* new LoraNotFound({ id, message: `The account has no LoRA ${id}` })
        }
        return toLora(row)
      })

      const deleteLora = Effect.fn("Training.deleteLora")(function* (accountId: AccountId, id: JobId) {
        const found = yield* lora(accountId, id)
        const now = DateTime.toDate(yield* DateTime.now)
        yield* sql`UPDATE loras SET deleted_at = ${now} WHERE id = ${id}`.pipe(Effect.orDie)
        // The record is gone either way. A file that cannot be deleted now is
        // left behind, and logged.
        for (const key of [loraKey(id), ...found.renders.map((render) => renderKey(id, render.n))]) {
          yield* store.remove(key).pipe(Effect.catch((error) => Effect.logWarning(error.message)))
        }
      })

      const open = (key: string) =>
        Effect.gen(function* () {
          const settings = yield* TrainSettings
          const link = yield* store.downloadLink(key, settings.clientLinkLifetime)
          if (Option.isSome(link)) {
            return { _tag: "Link", url: link.value } as const
          }
          return { _tag: "Bytes", bytes: yield* store.read(key).pipe(Effect.orDie) } as const
        })

      const loraFile = Effect.fn("Training.loraFile")(function* (accountId: AccountId, id: JobId) {
        yield* lora(accountId, id)
        return yield* open(loraKey(id))
      })

      const loraRender = Effect.fn("Training.loraRender")(function* (accountId: AccountId, id: JobId, n: number) {
        yield* lora(accountId, id)
        const rows = yield* sql<{ output: { renders?: ReadonlyArray<{ mime: string }> } }>`
          SELECT output FROM jobs WHERE id = ${id}
        `.pipe(Effect.orDie)
        const render = rows[0]?.output.renders?.[n]
        if (render === undefined) {
          return yield* new LoraNotFound({ id, message: `The LoRA has no render ${n}` })
        }
        return { ...(yield* open(renderKey(id, n))), mime: render.mime }
      })

      const purge = Effect.gen(function* () {
        const settings = yield* TrainSettings
        const now = yield* DateTime.now
        const before = DateTime.toDate(DateTime.subtractDuration(now, settings.moodboardRetention))
        let purged = 0
        // A moodboard's images go once a LoRA is trained on it, or a day after
        // it was made when no train job is using it.
        const boards = yield* sql<{ id: MoodboardId }>`
          SELECT m.id FROM moodboards m LEFT JOIN jobs j ON j.id = m.job_id
          WHERE m.images_deleted_at IS NULL
            AND (j.status = 'done' OR (m.created_at < ${before} AND (j.id IS NULL OR j.status = 'failed')))
          ORDER BY m.created_at
          LIMIT 20
        `
        for (const { id } of boards) {
          const images = yield* sql<{ n: number }>`SELECT n FROM moodboard_images WHERE moodboard_id = ${id}`
          let removed = true
          for (const { n } of images) {
            yield* store.remove(moodboardKey(id, n)).pipe(
              Effect.catch((error) =>
                Effect.logWarning(error.message).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      removed = false
                    })
                  )
                )
              )
            )
          }
          if (removed) {
            yield* sql`UPDATE moodboards SET images_deleted_at = ${DateTime.toDate(now)} WHERE id = ${id}`
            purged += images.length
          }
        }
        // Uploads whose job ended: the slices go, and the file too when the
        // job failed.
        const uploads = yield* sql<{ job_id: JobId; bytes: string | number; status: string }>`
          SELECT u.job_id, u.bytes, j.status FROM uploads u JOIN jobs j ON j.id = u.job_id
          WHERE j.status IN ('done', 'failed')
          LIMIT 20
        `
        for (const upload of uploads) {
          const keys: Array<string> = []
          if (!store.inBucket) {
            for (let part = 0; part * uploadPartBytes < Number(upload.bytes); part++) {
              keys.push(partKey(upload.job_id, part))
            }
          }
          if (upload.status === "failed") {
            keys.push(loraKey(upload.job_id))
          }
          for (const key of keys) {
            yield* store.remove(key).pipe(Effect.catch((error) => Effect.logWarning(error.message)))
          }
          yield* sql`DELETE FROM uploads WHERE job_id = ${upload.job_id}`
          purged += keys.length
        }
        return purged
      }).pipe(Effect.orDie, Effect.withSpan("Training.purge"))

      return Training.of({
        createMoodboard,
        addImage,
        moodboard,
        prepareTrain,
        claimMoodboard,
        prepareLoraImage,
        filesFor,
        file,
        uploadLink,
        uploadPart,
        checkResult,
        saveLora,
        loras,
        lora,
        deleteLora,
        loraFile,
        loraRender,
        purge
      })
    })
  )
}
