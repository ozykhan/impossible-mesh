// A stand-in for mflux's `mflux-train`, for tests. It trains nothing, but
// behaves like the real one where the worker can tell: it reads the config,
// needs a caption beside every image, prints a tqdm progress bar, saves a
// checkpoint zip with the LoRA adapter in it every `save_frequency` steps and
// at the end, and resumes from a checkpoint with `--resume`.
//
//   STAND_IN_LOG                 a file to append what it did to
//   STAND_IN_STOP_AT             crash right after saving the checkpoint at this step
//   STAND_IN_SECONDS_PER_STEP    the pace the progress bar reports (default 0.5)
//   STAND_IN_SLEEP_MS            how long each step really takes (default 0)
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { Safetensors } from "@impossible-mesh/protocol"
import { zip } from "./zip.ts"

const log = (line: string) => {
  if (process.env.STAND_IN_LOG) appendFileSync(process.env.STAND_IN_LOG, `${line}\n`)
}
const args = process.argv.slice(2)
const flag = (name: string) => {
  const at = args.indexOf(name)
  return at === -1 ? undefined : args[at + 1]
}

interface State {
  readonly config: { readonly data: string; readonly save_frequency: number; readonly seed: number }
  readonly output: string
  readonly total: number
}

let state: State
let start = 0
const resume = flag("--resume")
if (resume !== undefined) {
  state = JSON.parse(readFileSync(join(dirname(resume), "stand-in-state.json"), "utf8"))
  start = Number(/(\d+)_checkpoint\.zip$/.exec(resume)?.[1])
  log(`resume ${start}`)
} else {
  const configPath = flag("--config")
  if (configPath === undefined) {
    console.error("usage: mflux-train --config <file> | --resume <checkpoint.zip>")
    process.exit(2)
  }
  const config = JSON.parse(readFileSync(configPath, "utf8"))
  const images = readdirSync(config.data).filter((file) => /\.(png|jpe?g|webp)$/i.test(file))
  for (const image of images) {
    if (!existsSync(join(config.data, image.replace(/\.[^.]+$/, ".txt")))) {
      console.error(`ValueError: no caption for ${image}`)
      process.exit(1)
    }
  }
  // Like mflux, a fresh run never writes into a folder that is already there.
  let output = config.checkpoint.output_path
  if (existsSync(output)) output = `${output}_${Date.now()}`
  state = {
    config: { data: config.data, save_frequency: config.checkpoint.save_frequency, seed: config.seed },
    output,
    total: images.length * config.training_loop.num_epochs
  }
  log(`config ${images.length} images ${state.total} steps`)
}

const checkpoints = join(state.output, "checkpoints")
mkdirSync(checkpoints, { recursive: true })
writeFileSync(join(checkpoints, "stand-in-state.json"), JSON.stringify(state))

const save = (step: number) => {
  const name = String(step).padStart(7, "0")
  // Every B matrix starts at zero and moves away from it as training goes on.
  const values = (length: number, scale: number) =>
    Float32Array.from({ length }, (_, i) => Math.sin(i + state.config.seed) * scale)
  const adapter = Safetensors.write([
    { name: "transformer.blocks.0.attn.to_q.lora_A.weight", shape: [16, 32], values: values(16 * 32, 0.1) },
    { name: "transformer.blocks.0.attn.to_q.lora_B.weight", shape: [32, 16], values: values(32 * 16, step / 1000) }
  ])
  writeFileSync(
    join(checkpoints, `${name}_checkpoint.zip`),
    zip([
      { name: `${name}_adapter.safetensors`, data: adapter },
      { name: `${name}_optimizer.safetensors`, data: new Uint8Array(64) }
    ])
  )
}

const pace = Number(process.env.STAND_IN_SECONDS_PER_STEP ?? "0.5")
const stopAt = Number(process.env.STAND_IN_STOP_AT ?? "0")
const sleep = Number(process.env.STAND_IN_SLEEP_MS ?? "0")
for (let step = start + 1; step <= state.total; step++) {
  if (sleep > 0) Bun.sleepSync(sleep)
  const percent = Math.floor((step * 100) / state.total)
  process.stderr.write(
    `\r${String(percent).padStart(3)}%|${"#".repeat(percent / 10)}| ${step}/${state.total} [00:01<00:02, ${pace.toFixed(2)}s/it]`
  )
  if (step % state.config.save_frequency === 0 || step === state.total) {
    save(step)
    if (step === stopAt) {
      log(`stopped at ${step}`)
      process.exit(3)
    }
  }
}
process.stderr.write("\n")
log(`done ${state.total} in ${basename(state.output)}`)
