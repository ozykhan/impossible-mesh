import { freemem, totalmem } from "node:os"
import {
  type AssignedFile,
  type JobId,
  type LoraScore,
  type ProgressReport,
  Safetensors,
  type TrainInput,
  type TrainOutput,
  type TrainRender
} from "@impossible-mesh/protocol"
import { Clock, Effect, FileSystem, Option, Path, Schema, Stream } from "effect"
import { Digest } from "effect/crypto"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

// The model could not run the job. The coordinator is told, so the job fails
// at once instead of waiting for the lease to run out.
export class ModelFailed extends Schema.TaggedError<ModelFailed>()("ModelFailed", {
  message: Schema.String
}) {}

// What the job running on this worker can ask of the coordinator: the files it
// needs, a place to put its LoRA, and a way to say how far it has got.
export interface JobContext {
  readonly jobId: JobId
  readonly files: ReadonlyArray<AssignedFile>
  // The bytes of a file the job needs, checked against its SHA-256.
  fetch(file: AssignedFile): Effect.Effect<Uint8Array, ModelFailed>
  // Upload a train job's LoRA, before the result is handed in.
  upload(bytes: Uint8Array, sha256: string): Effect.Effect<void, ModelFailed>
  // Sent with the next heartbeat.
  progress(report: ProgressReport): Effect.Effect<void>
}

// mflux's training command. https://github.com/filipstrand/mflux
export const trainCommand = "mflux-train"

// How much memory the machine has, and how much is free now, in GB. On a Mac
// the kernel's memory pressure level says what share is available, which
// counts memory the system would give up at once; the free count alone
// misses that.
export const memoryGb = (): { readonly total: number; readonly free: number } => {
  const total = totalmem() / 1024 ** 3
  if (process.platform === "darwin") {
    const level = Bun.spawnSync(["sysctl", "-n", "kern.memorystatus_level"]).stdout.toString().trim()
    const percent = Number(level)
    if (level !== "" && Number.isFinite(percent) && percent >= 0 && percent <= 100) {
      return { total, free: (total * percent) / 100 }
    }
  }
  return { total, free: freemem() / 1024 ** 3 }
}

// The training settings, as mflux-train reads them: 512 pixels, rank 16,
// batch 1, 8-bit, gradient checkpointing and low RAM. This is what trained at
// 8.3 seconds a step in 13 GB on a Mac mini M4 Pro with 24 GB. Every layer of
// FLUX.2 klein 4B gets a LoRA: 5 double blocks and 20 single ones.
export const defaultConfig = (model: string) => ({
  model,
  steps: 40,
  guidance: 1.0,
  quantize: 8,
  low_ram: true,
  gradient_checkpointing: true,
  max_resolution: 512,
  training_loop: { num_epochs: 1, batch_size: 1 },
  optimizer: { name: "AdamW", learning_rate: 1e-4 },
  checkpoint: { output_path: "output", save_frequency: 100 },
  lora_layers: {
    targets: [
      ...[
        "attn.to_q",
        "attn.to_k",
        "attn.to_v",
        "attn.to_out",
        "attn.add_q_proj",
        "attn.add_k_proj",
        "attn.add_v_proj",
        "attn.to_add_out",
        "ff.linear_in",
        "ff.linear_out",
        "ff_context.linear_in",
        "ff_context.linear_out"
      ].map((module) => ({
        module_path: `transformer_blocks.{block}.${module}`,
        blocks: { start: 0, end: 5 },
        rank: 16
      })),
      ...["attn.to_qkv_mlp_proj", "attn.to_out"].map((module) => ({
        module_path: `single_transformer_blocks.{block}.${module}`,
        blocks: { start: 0, end: 20 },
        rank: 16
      }))
    ]
  }
})

// The config for one job: the template (the built-in one, or the operator's
// own), with this job's images, seed, length and output folder. Monitoring is
// dropped: its preview images and loss plots cost time and memory.
export const configFor = (
  template: Record<string, unknown>,
  job: { readonly data: string; readonly output: string; readonly seed: number; readonly epochs: number }
) => {
  const { monitoring: _monitoring, ...rest } = template
  return {
    ...rest,
    data: job.data,
    seed: job.seed,
    training_loop: { ...(template.training_loop as object | undefined), num_epochs: job.epochs },
    checkpoint: { save_frequency: 100, ...(template.checkpoint as object | undefined), output_path: job.output }
  }
}

// Reads a tqdm progress bar, as mflux-train prints it:
// " 12%|█▏   | 60/500 [08:18<1:00:51,  8.30s/it]". A fast run shows "it/s".
export const parseProgress = (line: string): ProgressReport | undefined => {
  const match = /(\d+)\/(\d+) \[[^\]]*?(?:([\d.]+)(s\/it|it\/s))?\]/.exec(line)
  if (match === null) return undefined
  const step = Number(match[1])
  const of = Number(match[2])
  if (!(of >= 1) || step > of) return undefined
  const rate = match[3] === undefined ? undefined : Number(match[3])
  const secondsPerStep =
    rate === undefined || !Number.isFinite(rate) ? undefined : match[4] === "s/it" ? rate : rate > 0 ? 1 / rate : 0
  return secondsPerStep === undefined ? { step, of } : { step, of, secondsPerStep }
}

// The step a checkpoint was saved at: "0000300_checkpoint.zip" is 300.
const checkpointStep = (file: string) => Number(/(\d+)_checkpoint\.zip$/.exec(file)?.[1] ?? Number.NaN)

// The prompts a new LoRA is test rendered with, once with it and once
// without. Plain subjects, so the style is what changes.
export const scorePrompts = [
  "a lighthouse on a rocky coast",
  "a bowl of fruit on a wooden table",
  "a portrait of an old fisherman",
  "a city street at night in the rain"
] as const

// The side of the test renders.
const renderSide = 512

// What the CLIP model is asked: how alike the renders are to the held-out
// images and to their prompts. It runs in mflux's own Python, which has torch
// and transformers. It reads a request file and prints one line of JSON.
export const scoreScript = `
import json, sys
import torch
from PIL import Image
from transformers import CLIPModel, CLIPProcessor

request = json.load(open(sys.argv[1]))
name = request["model"]
model = CLIPModel.from_pretrained(name).eval()
processor = CLIPProcessor.from_pretrained(name)
heldout = request["heldout"]
renders = request["renders"]
images = [Image.open(p).convert("RGB") for p in heldout + [r["path"] for r in renders]]
inputs = processor(text=[r["prompt"] for r in renders], images=images, return_tensors="pt", padding=True, truncation=True)
with torch.no_grad():
    out = model(**inputs)
image = out.image_embeds / out.image_embeds.norm(dim=-1, keepdim=True)
text = out.text_embeds / out.text_embeds.norm(dim=-1, keepdim=True)
held = image[: len(heldout)]
shown = image[len(heldout) :]
style = (shown @ held.T).mean(dim=1)
prompt = (shown * text).sum(dim=1)

def average(values, lora):
    picked = [float(v) for v, r in zip(values, renders) if r["lora"] == lora]
    return sum(picked) / len(picked)

print(json.dumps({
    "model": name,
    "styleWith": average(style, True),
    "styleWithout": average(style, False),
    "promptWith": average(prompt, True),
    "promptWithout": average(prompt, False),
}))
`

const decodeScore = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.String,
      styleWith: Schema.Finite,
      styleWithout: Schema.Finite,
      promptWith: Schema.Finite,
      promptWithout: Schema.Finite
    })
  )
)

export interface TrainerOptions {
  // Where jobs keep their files between attempts: `<home>/train/<job id>`.
  readonly home: string
  readonly baseModel: string
  // The image model and its settings, for the test renders.
  readonly renderModel: string
  readonly renderCommand: string
  readonly renderSteps: number
  readonly quantize: Option.Option<number>
  // The operator's own mflux-train config to start from, if any.
  readonly template: Option.Option<Record<string, unknown>>
  // How long a step should take here. A run more than `slowFactor` times
  // slower, measured over 20 steps, is given up: the machine is swapping.
  readonly secondsPerStep: number
  readonly slowFactor: number
  // The Python that runs the CLIP score. When missing, mflux-train's own.
  readonly python: Option.Option<string>
  readonly clipModel: string
  readonly loraScale: number
}

// Splits a process's output into lines, at carriage returns too: tqdm redraws
// its bar with them.
const lines = <E, R>(output: Stream.Stream<Uint8Array, E, R>) =>
  output.pipe(
    Stream.decodeText(),
    Stream.map((text) => text.replaceAll("\r", "\n")),
    Stream.splitLines,
    Stream.filter((line) => line.trim() !== "")
  )

// Trains a style LoRA with mflux-train, scores it and uploads it.
export const makeTrainer = Effect.fnUntraced(function* (options: TrainerOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const failed = (message: string) => new ModelFailed({ message })
  const platform = <A, R>(effect: Effect.Effect<A, unknown, R>) =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof ModelFailed ? error : failed((error as { message?: string }).message ?? String(error))
      )
    )

  // Run a command to the end. Its output is logged at debug level and its
  // last lines go into the error when it fails.
  const run = Effect.fnUntraced(function* (
    command: string,
    args: ReadonlyArray<string>,
    cwd: string,
    onLine: (line: string) => Effect.Effect<void, ModelFailed> = () => Effect.void
  ) {
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd }))
    const tail: Array<string> = []
    yield* lines(handle.all).pipe(
      Stream.runForEach((line) =>
        Effect.gen(function* () {
          tail.push(line)
          if (tail.length > 20) tail.shift()
          yield* Effect.logDebug(`[${path.basename(command)}] ${line}`)
          yield* onLine(line)
        })
      )
    )
    const exitCode = yield* handle.exitCode
    if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
      return yield* failed(`${path.basename(command)} exited with code ${exitCode}:\n${tail.join("\n").trim()}`)
    }
    // Output collected for callers that read it, such as the score.
    return tail
  }, Effect.scoped)

  // A file is fetched again unless it is already there with the right size,
  // from an earlier attempt at the same job.
  const fetchTo = Effect.fnUntraced(function* (job: JobContext, file: AssignedFile, to: string) {
    const kept = yield* fs.stat(to).pipe(Effect.option)
    if (Option.isSome(kept) && Number(kept.value.size) === file.bytes) return
    yield* fs.writeFile(to, yield* job.fetch(file))
  })

  const newestCheckpoint = Effect.fnUntraced(function* (directory: string) {
    const found: Array<{ readonly file: string; readonly step: number }> = []
    for (const entry of yield* fs.readDirectory(directory)) {
      if (!entry.startsWith("output")) continue
      const checkpoints = path.join(directory, entry, "checkpoints")
      if (!(yield* fs.exists(checkpoints))) continue
      for (const file of yield* fs.readDirectory(checkpoints)) {
        const step = checkpointStep(file)
        if (Number.isFinite(step)) found.push({ file: path.join(checkpoints, file), step })
      }
    }
    return found.sort((a, b) => b.step - a.step)[0]
  })

  // The Python mflux runs in: the interpreter on the first line of the
  // mflux-train script that uv installs.
  const pythonOf = Effect.gen(function* () {
    if (Option.isSome(options.python)) return options.python.value
    const script = Bun.which(trainCommand, { PATH: process.env.PATH ?? "" })
    if (script === null) return undefined
    const first = (yield* fs.readFileString(script)).split("\n", 1)[0] ?? ""
    return first.startsWith("#!") ? first.slice(2).trim().split(" ")[0] : undefined
  })

  // Keeps the Mac from sleeping while it trains. Stopped with the job.
  const stayAwake = Effect.gen(function* () {
    if (Bun.which("caffeinate", { PATH: process.env.PATH ?? "" }) === null) return
    yield* spawner.spawn(ChildProcess.make("caffeinate", ["-i"])).pipe(Effect.ignore)
  })

  const score = Effect.fnUntraced(function* (
    directory: string,
    heldout: ReadonlyArray<string>,
    renders: ReadonlyArray<{ readonly path: string; readonly prompt: string; readonly lora: boolean }>
  ) {
    const python = yield* pythonOf
    if (python === undefined) {
      return yield* failed(`Could not find the Python that runs ${trainCommand}`)
    }
    const script = path.join(directory, "score.py")
    const request = path.join(directory, "score.json")
    yield* fs.writeFileString(script, scoreScript)
    yield* fs.writeFileString(request, JSON.stringify({ model: options.clipModel, heldout, renders }))
    const output = yield* run(python, [script, request], directory)
    const last = output.findLast((line) => line.trim().startsWith("{"))
    if (last === undefined) {
      return yield* failed("The score script printed no result")
    }
    return yield* decodeScore(last).pipe(Effect.mapError(() => failed(`The score script printed ${last}`)))
  })

  const train = Effect.fnUntraced(function* (input: TrainInput, job: JobContext) {
    const trigger = input.trigger
    const seed = input.seed
    const steps = input.steps
    if (trigger === undefined || seed === undefined || steps === undefined) {
      return yield* failed("The coordinator did not fill in the job's trigger, seed and steps")
    }
    const directory = path.join(options.home, "train", job.jobId)
    const data = path.join(directory, "data")
    const heldoutDir = path.join(directory, "heldout")
    yield* fs.makeDirectory(data, { recursive: true })
    yield* fs.makeDirectory(heldoutDir, { recursive: true })

    // The moodboard: every training image with its caption beside it, as
    // mflux-train wants, and the held-out images apart.
    const training = job.files.filter((file) => file.role === "train")
    const heldout: Array<string> = []
    for (const file of job.files) {
      if (file.role === "train") {
        const to = path.join(data, file.name)
        yield* fetchTo(job, file, to)
        yield* fs.writeFileString(to.replace(/\.[^.]+$/, ".txt"), file.caption ?? `in the style of ${trigger}`)
      } else if (file.role === "heldout") {
        const to = path.join(heldoutDir, file.name)
        yield* fetchTo(job, file, to)
        heldout.push(to)
      }
    }
    if (training.length === 0 || steps % training.length !== 0) {
      return yield* failed(`${steps} steps is not a whole number of passes over ${training.length} images`)
    }
    const epochs = steps / training.length

    // How long training has taken so far, over every attempt.
    const statePath = path.join(directory, "state.json")
    const state = yield* fs.readFileString(statePath).pipe(
      Effect.map((text) => JSON.parse(text) as { trainMs: number }),
      Effect.orElseSucceed(() => ({ trainMs: 0 }))
    )

    // Carry on from the newest checkpoint, from an earlier attempt that was
    // cut off, or start afresh.
    const resumeFrom = yield* newestCheckpoint(directory)
    if (resumeFrom === undefined || resumeFrom.step < steps) {
      let args: Array<string>
      if (resumeFrom === undefined) {
        const configPath = path.join(directory, "config.json")
        const template = Option.getOrElse(options.template, () => defaultConfig(options.baseModel))
        yield* fs.writeFileString(
          configPath,
          JSON.stringify(configFor(template, { data, output: path.join(directory, "output"), seed, epochs }), null, 2)
        )
        args = ["--config", configPath]
        yield* Effect.logInfo(`training ${steps} steps on ${training.length} images`)
      } else {
        args = ["--resume", resumeFrom.file]
        yield* Effect.logInfo(`resuming training at step ${resumeFrom.step} of ${steps}`)
      }

      yield* stayAwake.pipe(Effect.forkScoped)
      let firstStep: number | undefined
      const startedAt = yield* Clock.currentTimeMillis
      yield* run(trainCommand, args, directory, (line) =>
        Effect.gen(function* () {
          const report = parseProgress(line)
          if (report === undefined) return
          yield* job.progress(report)
          firstStep ??= report.step
          // A machine that is swapping trains several times slower. Better
          // to give up than to hold the job for hours.
          if (
            report.step - firstStep >= 20 &&
            report.secondsPerStep !== undefined &&
            report.secondsPerStep > options.secondsPerStep * options.slowFactor
          ) {
            return yield* failed(
              `Training ran at ${report.secondsPerStep.toFixed(1)} s a step, more than ${options.slowFactor} times the ${options.secondsPerStep} s expected. Free some memory (Docker?) and try again`
            )
          }
        })
      ).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            const ms = (yield* Clock.currentTimeMillis) - startedAt
            yield* fs.writeFileString(statePath, JSON.stringify({ trainMs: state.trainMs + ms })).pipe(Effect.ignore)
          })
        )
      )
    }

    // mflux saves a last checkpoint when training ends. The LoRA is the
    // adapter inside it.
    const final = yield* newestCheckpoint(directory)
    if (final === undefined || final.step < steps) {
      return yield* failed(`${trainCommand} finished without a checkpoint at step ${steps}`)
    }
    const unpacked = path.join(directory, "final")
    yield* fs.remove(unpacked, { recursive: true }).pipe(Effect.ignore)
    yield* run("unzip", ["-o", "-j", final.file, "*_adapter.safetensors", "-d", unpacked], directory)
    const adapter = (yield* fs.readDirectory(unpacked)).find((file) => file.endsWith(".safetensors"))
    if (adapter === undefined) {
      return yield* failed(`The last checkpoint holds no LoRA adapter`)
    }
    const lora = yield* fs.readFile(path.join(unpacked, adapter))
    const facts = Safetensors.checkLora(lora)
    if (typeof facts === "string") {
      return yield* failed(`The trained LoRA is not usable: ${facts}`)
    }
    yield* job.progress({ step: steps, of: steps })

    // Test renders: each prompt without the LoRA and with it, from the same
    // seed. Kept, so a job cut off while scoring does not render them again.
    const scoreStarted = yield* Clock.currentTimeMillis
    const renderDir = path.join(directory, "renders")
    yield* fs.makeDirectory(renderDir, { recursive: true })
    const loraPath = path.join(unpacked, adapter)
    const renders: Array<{ readonly path: string; readonly prompt: string; readonly lora: boolean; seed: number }> = []
    for (const [index, prompt] of scorePrompts.entries()) {
      for (const withLora of [false, true]) {
        const file = path.join(renderDir, `${index}-${withLora ? "lora" : "base"}.png`)
        const renderSeed = (seed + index) % 4_294_967_296
        if (!(yield* fs.exists(file))) {
          yield* run(
            options.renderCommand,
            [
              "--model",
              options.renderModel,
              `--prompt=${withLora ? `${prompt}, in the style of ${trigger}` : prompt}`,
              "--width",
              String(renderSide),
              "--height",
              String(renderSide),
              "--seed",
              String(renderSeed),
              "--steps",
              String(options.renderSteps),
              "--output",
              file,
              ...Option.match(options.quantize, { onNone: () => [], onSome: (bits) => ["-q", String(bits)] }),
              ...(withLora ? ["--lora", loraPath, String(options.loraScale)] : [])
            ],
            directory
          )
        }
        renders.push({ path: file, prompt, lora: withLora, seed: renderSeed })
      }
    }
    const renderBytes: Array<Uint8Array> = []
    const described: Array<TrainRender> = []
    for (const render of renders) {
      const bytes = yield* fs.readFile(render.path)
      const image = new Bun.Image(bytes)
      const { height, width } = yield* Effect.promise(() => image.metadata())
      renderBytes.push(bytes)
      described.push({
        prompt: render.prompt,
        lora: render.lora,
        seed: render.seed,
        sha256: yield* digest.digestHex(Digest.sha256, bytes),
        mime: "image/png",
        width,
        height,
        bytes: bytes.length
      })
    }

    // A score that cannot be measured does not stop the LoRA being
    // delivered.
    const measured: LoraScore | null = yield* score(directory, heldout, renders).pipe(
      Effect.catch((error) => Effect.logWarning(`could not score the LoRA: ${error.message}`).pipe(Effect.as(null)))
    )
    const scoreMs = (yield* Clock.currentTimeMillis) - scoreStarted

    const sha256 = yield* digest.digestHex(Digest.sha256, lora)
    yield* job.upload(lora, sha256)
    const finalState = yield* fs.readFileString(statePath).pipe(
      Effect.map((text) => JSON.parse(text) as { trainMs: number }),
      Effect.orElseSucceed(() => state)
    )
    const output: TrainOutput = {
      task: "train",
      lora: { sha256, bytes: lora.length, rank: facts.rank },
      baseModel: options.baseModel,
      renderModel: options.renderModel,
      trigger,
      steps,
      seed,
      resolution: renderSide,
      renders: described,
      score: measured,
      trainMs: Math.round(finalState.trainMs),
      scoreMs
    }
    return {
      output,
      renders: renderBytes,
      // The job's files are only deleted once the coordinator has the
      // result. Until then a restart picks up from them.
      cleanup: fs.remove(directory, { recursive: true }).pipe(Effect.ignore)
    }
  }, Effect.scoped)

  return {
    train: (input: TrainInput, job: JobContext) => platform(train(input, job)),
    // Deletes the files of jobs this worker gave up on long ago.
    sweep: Effect.gen(function* () {
      const root = path.join(options.home, "train")
      if (!(yield* fs.exists(root))) return
      const now = yield* Clock.currentTimeMillis
      for (const entry of yield* fs.readDirectory(root)) {
        const full = path.join(root, entry)
        const info = yield* fs.stat(full)
        const modified = Option.getOrElse(info.mtime, () => new Date(now)).getTime()
        if (now - modified > 2 * 24 * 60 * 60 * 1000) {
          yield* fs.remove(full, { recursive: true })
          yield* Effect.logInfo(`deleted the files of old train job ${entry}`)
        }
      }
    }).pipe(Effect.ignore)
  }
})
