// A stand-in for mflux's `mflux-generate-flux2`, for tests. It writes a PNG of
// the size asked for, made from the seed, the prompt and the LoRA, and notes
// what it was asked in STAND_IN_LOG.
import { appendFileSync, existsSync, writeFileSync } from "node:fs"
import { Png } from "@impossible-mesh/protocol"

const args = process.argv.slice(2)
const flag = (name: string) => {
  const at = args.indexOf(name)
  return at === -1 ? undefined : args[at + 1]
}
const prompt = args.find((arg) => arg.startsWith("--prompt="))?.slice("--prompt=".length) ?? ""
const width = Number(flag("--width") ?? "1024")
const height = Number(flag("--height") ?? "1024")
const seed = Number(flag("--seed") ?? "0")
const loraAt = args.indexOf("--lora")
const lora = loraAt === -1 ? undefined : { path: args[loraAt + 1]!, scale: args[loraAt + 2]! }
if (lora !== undefined && !existsSync(lora.path)) {
  console.error(`no LoRA at ${lora.path}`)
  process.exit(1)
}
if (process.env.STAND_IN_LOG) {
  appendFileSync(
    process.env.STAND_IN_LOG,
    `render ${width}x${height} seed ${seed} ${lora === undefined ? "no lora" : `lora ${lora.path} ${lora.scale}`} prompt ${prompt}\n`
  )
}
let state = Bun.hash.crc32(`${seed} ${prompt} ${lora?.path ?? ""}`) >>> 0 || 1
const rgb = new Uint8Array(width * height * 3)
for (let i = 0; i < rgb.length; i++) {
  state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
  rgb[i] = state >>> 24
}
writeFileSync(flag("--output") ?? "image.png", Png.encodeRgb(width, height, rgb))
