import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { Authorization } from "./Auth.ts"
import { JobId, MoodboardId, Sha256Hex } from "./Ids.ts"
import { Rights } from "./Moodboards.ts"
import { LoraScore, LoraTrigger } from "./Task.ts"

// What the coordinator makes of a LoRA's score:
//   passed    the renders with it look more like the held-out images than
//             the ones without, still follow their prompts, and copy no
//             moodboard image
//   low       it missed one of those. The LoRA is delivered and paid for all
//             the same: the score is advice
//   unscored  the node could not measure it
export const LoraVerdict = Schema.Literals(["passed", "low", "unscored"])
export type LoraVerdict = typeof LoraVerdict.Type

export const Lora = Schema.Struct({
  // The id of the train job that made it. Image jobs name the LoRA by it.
  id: JobId,
  moodboard: MoodboardId,
  trigger: LoraTrigger,
  baseModel: Schema.String,
  sha256: Sha256Hex,
  bytes: Schema.Int,
  rank: Schema.Int,
  steps: Schema.Int,
  // How many moodboard images it was trained on.
  images: Schema.Int,
  rights: Rights,
  score: Schema.NullOr(LoraScore),
  // How close the nearest render with the LoRA came to a moodboard image, in
  // bits of their 64-bit perceptual hashes. Few bits means a near copy.
  nearestBoardBits: Schema.NullOr(Schema.Int),
  verdict: LoraVerdict,
  // The verdict in words.
  verdictDetail: Schema.String,
  // The test renders, numbered from 0, to fetch from /loras/:id/renders/:n.
  renders: Schema.Array(Schema.Struct({ n: Schema.Int, prompt: Schema.String, lora: Schema.Boolean })),
  createdAt: Schema.DateTimeUtc
})
export type Lora = typeof Lora.Type

export class LoraNotFound extends Schema.TaggedError<LoraNotFound>()(
  "LoraNotFound",
  { id: JobId, message: Schema.String },
  { httpApiStatus: 404 }
) {}

const bytes = (contentType: string) => Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array({ contentType }))

// LoRAs are private to the account that paid for them and kept until it
// deletes them.
export class LorasApi extends HttpApiGroup.make("loras")
  .add(
    HttpApiEndpoint.get("list", "/", { success: Schema.Struct({ loras: Schema.Array(Lora) }) }),
    HttpApiEndpoint.get("get", "/:id", { params: { id: JobId }, success: Lora, error: LoraNotFound }),
    // Deletes the file and the renders. Image jobs can no longer name it.
    HttpApiEndpoint.delete("delete", "/:id", { params: { id: JobId }, error: LoraNotFound }),
    // The LoRA file (safetensors), or a redirect to a short-lived link.
    HttpApiEndpoint.get("file", "/:id/file", {
      params: { id: JobId },
      success: bytes("application/octet-stream"),
      error: LoraNotFound
    }),
    // A test render, or a redirect to a short-lived link.
    HttpApiEndpoint.get("render", "/:id/renders/:n", {
      params: { id: JobId, n: Schema.FiniteFromString.check(Schema.isInt()) },
      success: [bytes("image/png"), bytes("image/jpeg"), bytes("image/webp")],
      error: LoraNotFound
    })
  )
  .middleware(Authorization)
  .prefix("/loras") {}
