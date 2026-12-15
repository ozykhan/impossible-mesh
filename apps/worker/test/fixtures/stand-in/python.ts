// A stand-in for the Python in mflux's environment, for tests: asked to run the
// CLIP score script on a request file, it checks the images are there and
// prints a made-up score. STAND_IN_SCORE_FAIL makes it fail, as a machine
// without CLIP would.
import { existsSync, readFileSync } from "node:fs"

const [script, requestPath] = process.argv.slice(2)
if (script === undefined || requestPath === undefined || !existsSync(script)) {
  console.error("usage: python <score.py> <request.json>")
  process.exit(2)
}
if (process.env.STAND_IN_SCORE_FAIL) {
  console.error("ModuleNotFoundError: No module named 'transformers'")
  process.exit(1)
}
const request = JSON.parse(readFileSync(requestPath, "utf8"))
for (const path of [...request.heldout, ...request.renders.map((render: { path: string }) => render.path)]) {
  if (!existsSync(path)) {
    console.error(`no image at ${path}`)
    process.exit(1)
  }
}
console.log("loading CLIP")
console.log(
  JSON.stringify({ model: request.model, styleWith: 0.81, styleWithout: 0.72, promptWith: 0.29, promptWithout: 0.3 })
)
