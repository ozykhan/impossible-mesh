// A small command line client for the train lane: upload a folder of images
// as a moodboard, train a style LoRA on it, watch it train, fetch the LoRA and
// its test renders, and make images in its style.
//
//   MESH_API_KEY     the account's API key (required)
//   COORDINATOR_URL  the coordinator, http://localhost:8787 when not set
import { BunRuntime, BunServices } from "@effect/platform-bun"
import {
  Authorization,
  type Job,
  type JobId,
  type Lora,
  MeshApi,
  MoodboardImageSide,
  MoodboardMaxImages,
  MoodboardMinImages,
  TrainDefaultSteps
} from "@impossible-mesh/protocol"
import { Config, Console, Data, Duration, Effect, FileSystem, Layer, Option, Path, Redacted, Runtime } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { FetchHttpClient, HttpClientRequest } from "effect/http"
import { HttpApiClient, HttpApiMiddleware } from "effect/http-api"

// Something the person should fix, said once without a stack trace.
class Refused extends Data.TaggedError("Refused")<{ readonly message: string }> {
  override readonly [Runtime.errorReported] = false
}
const refuse = (message: string) => Console.error(message).pipe(Effect.andThen(Effect.fail(new Refused({ message }))))

const settings = Effect.gen(function* () {
  const baseUrl = yield* Config.URL("COORDINATOR_URL").pipe(Config.withDefault(new URL("http://localhost:8787")))
  const apiKey = yield* Config.Redacted("MESH_API_KEY").pipe(Config.option)
  if (Option.isNone(apiKey)) {
    return yield* refuse("Set MESH_API_KEY to the API key of the account that pays.")
  }
  return { baseUrl, apiKey: Redacted.value(apiKey.value) }
})

// The typed client, sending the API key with every request.
const connect = Effect.gen(function* () {
  const { apiKey, baseUrl } = yield* settings
  return yield* HttpApiClient.make(MeshApi, { baseUrl }).pipe(
    Effect.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
          next(HttpClientRequest.bearerToken(request, apiKey))
        )
      )
    )
  )
})

// Bytes the coordinator serves, or redirects to a link into the bucket for.
const download = Effect.fnUntraced(function* (path: string) {
  const { apiKey, baseUrl } = yield* settings
  return yield* Effect.tryPromise({
    try: async () => {
      const response = await fetch(new URL(path, baseUrl), { headers: { authorization: `Bearer ${apiKey}` } })
      if (!response.ok) throw new Error(`${path} answered ${response.status}`)
      return new Uint8Array(await response.arrayBuffer())
    },
    catch: (error) => new Refused({ message: (error as Error).message })
  })
})

const size = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`

const minutes = (seconds: number) =>
  seconds >= 3600 ? `${(seconds / 3600).toFixed(1)} h` : `${Math.max(1, Math.round(seconds / 60))} min`

const describe = (job: Job) => {
  if (job.status === "failed") return `failed: ${job.error?.message ?? "no reason given"}`
  if (job.status === "done") return "done"
  const progress =
    job.progress === null
      ? ""
      : `, step ${job.progress.step} of ${job.progress.of}${job.progress.etaSeconds === null ? "" : `, about ${minutes(job.progress.etaSeconds)} left`}`
  return `${job.status === "leased" ? "running" : job.status}${progress}`
}

// Polls the job until it ends, saying each time it moves.
const waitFor = Effect.fnUntraced(function* (id: JobId, every: Duration.Duration) {
  const mesh = yield* connect
  let said = ""
  while (true) {
    const job = yield* mesh.jobs.get({ params: { id } })
    const line = describe(job)
    if (line !== said) {
      yield* Console.log(`${new Date().toLocaleTimeString()}  ${line}`)
      said = line
    }
    if (job.status === "done" || job.status === "failed") return job
    yield* Effect.sleep(every)
  }
})

const showLora = (lora: Lora) =>
  Effect.gen(function* () {
    yield* Console.log(`LoRA     ${lora.id}`)
    yield* Console.log(`trigger  ${lora.trigger} (prompts rendered with it end in "in the style of ${lora.trigger}")`)
    yield* Console.log(`trained  ${lora.steps} steps on ${lora.images} images, rank ${lora.rank}, ${lora.baseModel}`)
    yield* Console.log(`file     ${size(lora.bytes)}, sha256 ${lora.sha256}`)
    yield* Console.log(`verdict  ${lora.verdict}: ${lora.verdictDetail}`)
    if (lora.score !== null) {
      const { promptWith, promptWithout, styleWith, styleWithout } = lora.score
      yield* Console.log(
        `score    style ${styleWithout.toFixed(3)} -> ${styleWith.toFixed(3)}, prompt ${promptWithout.toFixed(3)} -> ${promptWith.toFixed(3)} (without -> with)`
      )
    }
  })

// Saves the LoRA, its test renders and the train job's receipt in `folder`.
const saveLora = Effect.fnUntraced(function* (id: JobId, folder: string) {
  const mesh = yield* connect
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const lora = yield* mesh.loras.get({ params: { id } })
  const job = yield* mesh.jobs.get({ params: { id } })
  yield* fs.makeDirectory(folder, { recursive: true })
  yield* fs.writeFile(path.join(folder, `${lora.trigger}.safetensors`), yield* download(`/loras/${id}/file`))
  for (const render of lora.renders) {
    const name = `${render.n}-${render.lora ? "with" : "without"}-${render.prompt.replaceAll(/[^a-z0-9]+/gi, "-")}.png`
    yield* fs.writeFile(path.join(folder, name), yield* download(`/loras/${id}/renders/${render.n}`))
  }
  yield* fs.writeFileString(
    path.join(folder, "receipt.json"),
    JSON.stringify({ lora, receipt: job.receipt, output: job.output }, null, 2)
  )
  yield* Console.log(`saved the LoRA, ${lora.renders.length} test renders and the receipt in ${folder}`)
})

const imageExtensions = /\.(png|jpe?g|webp|heic|avif)$/i

// `train <folder>`: upload the folder's images as a moodboard and train a
// LoRA on it.
const train = Command.make(
  "train",
  {
    folder: Argument.String("folder"),
    steps: Flag.Int("steps").pipe(
      Flag.withDefault(TrainDefaultSteps),
      Flag.withDescription("How long to train, 200 to 1500")
    ),
    own: Flag.Boolean("own").pipe(
      Flag.withDefault(false),
      Flag.withDescription("State that you own these images, or have the right to train on them")
    ),
    wait: Flag.Boolean("wait").pipe(Flag.withDefault(true), Flag.withDescription("Wait for the LoRA, and save it"))
  },
  Effect.fn(function* ({ folder, own, steps, wait }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (!own) {
      return yield* refuse(
        "Train only on images you own or may train on. Pass --own to state that these are, and the statement is kept with the LoRA."
      )
    }
    const files = (yield* fs.readDirectory(folder)).filter((file) => imageExtensions.test(file)).sort()
    if (files.length < MoodboardMinImages || files.length > MoodboardMaxImages) {
      return yield* refuse(
        `${folder} has ${files.length} images. A moodboard holds ${MoodboardMinImages} to ${MoodboardMaxImages}.`
      )
    }
    const mesh = yield* connect
    const board = yield* mesh.moodboards.create({
      payload: { rights: "own", name: path.basename(path.resolve(folder)) }
    })
    yield* Console.log(`moodboard ${board.id}: uploading ${files.length} images`)
    for (const file of files) {
      const original = yield* fs.readFile(path.join(folder, file))
      // Scaled down here, so the upload is small. The coordinator scales and
      // re-encodes it again in any case.
      const image = yield* Effect.promise(() => {
        const source = new Bun.Image(original).resize(MoodboardImageSide, MoodboardImageSide, {
          fit: "inside",
          withoutEnlargement: true
        })
        return (file.toLowerCase().endsWith(".png") ? source.png() : source.jpeg({ quality: 92 })).bytes()
      })
      // A caption beside the image, as `<name>.txt`, says what it shows.
      const captionFile = path.join(folder, file.replace(imageExtensions, ".txt"))
      const caption = (yield* fs.exists(captionFile)) ? (yield* fs.readFileString(captionFile)).trim() : ""
      yield* mesh.moodboards.addImage({
        params: { id: board.id },
        payload: { image, ...(caption === "" ? {} : { caption }) }
      })
      yield* Console.log(`  ${file}${caption === "" ? "" : `: ${caption}`}`)
    }
    const job = yield* mesh.jobs.submit({ payload: { input: { task: "train", moodboard: board.id, steps } } })
    if (job.input.task !== "train") return
    yield* Console.log(
      `train job ${job.id}: ${job.input.steps} steps, trigger "${job.input.trigger}", ${job.price} credits held`
    )
    if (!wait) return
    const done = yield* waitFor(job.id, Duration.seconds(15))
    if (done.status !== "done") return
    yield* showLora(yield* mesh.loras.get({ params: { id: job.id } }))
    yield* saveLora(job.id, `lora-${job.id.slice(0, 8)}`)
  })
).pipe(Command.withDescription("Upload a folder of 20 to 40 images and train a style LoRA on them"))

const jobId = Argument.String("id").pipe(Argument.map((id) => id as JobId))

// `job <id>`: where a job has got. `--wait` follows it to the end.
const job = Command.make(
  "job",
  { id: jobId, wait: Flag.Boolean("wait").pipe(Flag.withDefault(false)) },
  Effect.fn(function* ({ id, wait }) {
    const mesh = yield* connect
    if (wait) {
      yield* waitFor(id, Duration.seconds(15))
    } else {
      yield* Console.log(describe(yield* mesh.jobs.get({ params: { id } })))
    }
  })
).pipe(Command.withDescription("Show how far a job has got"))

const loras = Command.make(
  "loras",
  {},
  Effect.fn(function* () {
    const mesh = yield* connect
    const { loras } = yield* mesh.loras.list()
    if (loras.length === 0) {
      return yield* Console.log("No LoRAs yet.")
    }
    for (const lora of loras) {
      yield* Console.log(`${lora.id}  ${lora.trigger}  ${lora.steps} steps  ${lora.verdict}`)
    }
  })
).pipe(Command.withDescription("List the account's LoRAs"))

const lora = Command.make(
  "lora",
  {
    id: jobId,
    out: Flag.String("out").pipe(Flag.optional, Flag.withDescription("Save the file, renders and receipt here"))
  },
  Effect.fn(function* ({ id, out }) {
    const mesh = yield* connect
    yield* showLora(yield* mesh.loras.get({ params: { id } }))
    if (Option.isSome(out)) {
      yield* saveLora(id, out.value)
    }
  })
).pipe(Command.withDescription("Show a LoRA and its score, and save it"))

const deleteLora = Command.make(
  "delete-lora",
  { id: jobId },
  Effect.fn(function* ({ id }) {
    const mesh = yield* connect
    yield* mesh.loras.delete({ params: { id } })
    yield* Console.log(`deleted LoRA ${id}`)
  })
).pipe(Command.withDescription("Delete a LoRA, its file and its renders"))

// `image <prompt> --lora <id>`: one image in the LoRA's style.
const image = Command.make(
  "image",
  {
    prompt: Argument.String("prompt"),
    lora: Flag.String("lora").pipe(Flag.withDescription("The LoRA to render with")),
    scale: Flag.Finite("scale").pipe(Flag.withDefault(0.75), Flag.withDescription("How strongly to apply it, 0 to 2")),
    width: Flag.Int("width").pipe(Flag.withDefault(1024)),
    height: Flag.Int("height").pipe(Flag.withDefault(1024)),
    out: Flag.String("out").pipe(Flag.withDefault("image.png"))
  },
  Effect.fn(function* ({ height, lora, out, prompt, scale, width }) {
    const mesh = yield* connect
    const fs = yield* FileSystem.FileSystem
    const job = yield* mesh.jobs.submit({
      payload: { input: { task: "image", prompt, width, height, lora: { id: lora as JobId, scale } } }
    })
    yield* Console.log(`image job ${job.id}: ${job.price} credits held`)
    const done = yield* waitFor(job.id, Duration.seconds(2))
    if (done.status !== "done") return
    yield* fs.writeFile(out, yield* download(`/jobs/${job.id}/image`))
    yield* Console.log(`saved ${out}`)
  })
).pipe(Command.withDescription("Make an image in the style of a LoRA"))

Command.make("client").pipe(
  Command.withSubcommands([train, job, loras, lora, deleteLora, image]),
  Command.run({ version: "0.0.0" }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain
)
