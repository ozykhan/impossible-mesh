import { Schema } from "effect"
import { Sha256Hex } from "./Ids.ts"

// The kinds of work the network can do. "echo" is a stand-in that returns its
// text, optionally after a delay, so the whole job loop can be exercised
// without a model. "image" makes a picture from a text prompt. "search"
// searches the web and returns a list of results.
export const TaskKind = Schema.Literals(["echo", "image", "search"])
export type TaskKind = typeof TaskKind.Type

export const EchoInput = Schema.Struct({
  task: Schema.Literal("echo"),
  text: Schema.String.check(Schema.isMaxLength(10_000)),
  // How long the worker pretends to work, in milliseconds.
  delayMs: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300_000 })))
})
export type EchoInput = typeof EchoInput.Type

export const EchoOutput = Schema.Struct({
  task: Schema.Literal("echo"),
  text: Schema.String
})
export type EchoOutput = typeof EchoOutput.Type

// One side of an image, in pixels. Models work in blocks of 64 pixels.
export const ImageSide = Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 1536 }), Schema.isMultipleOf(64))

export const ImageSize = Schema.Struct({
  width: ImageSide,
  height: ImageSide
})
export type ImageSize = typeof ImageSize.Type

export const MaxSeed = 4_294_967_295

export const ImageInput = Schema.Struct({
  task: Schema.Literal("image"),
  prompt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
  // Only the sizes the coordinator lists are accepted. Anything else is
  // refused with the list.
  width: ImageSide,
  height: ImageSide,
  // When missing, the coordinator picks one and stores it in the input
  // before the job is queued, so running the same input again makes the same
  // image.
  seed: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MaxSeed }))),
  // When missing, any node that can run `image` takes the job with its own
  // model. Otherwise only nodes that list this model do.
  model: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  // When missing, the node uses its model's usual number of steps.
  steps: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })))
})
export type ImageInput = typeof ImageInput.Type

export const ImageMime = Schema.Literals(["image/png", "image/jpeg", "image/webp"])
export type ImageMime = typeof ImageMime.Type

// What a finished image job returns. The image's bytes are not in it, so a job
// stays small to poll: they are fetched separately, and `sha256` ties them to
// this output. The node signs the hash of this output, so its signature covers
// the bytes too.
export const ImageOutput = Schema.Struct({
  task: Schema.Literal("image"),
  image: Schema.Struct({
    // The SHA-256 of the image's bytes.
    sha256: Sha256Hex,
    mime: ImageMime,
    width: Schema.Int,
    height: Schema.Int,
    bytes: Schema.Int
  }),
  // The model that actually ran.
  model: Schema.String,
  seed: Schema.Int,
  steps: Schema.Int,
  // The bits the model was quantized to, when it was. Two nodes that quantize
  // differently make slightly different images from the same seed, so checks
  // report it next to how far apart two images are.
  quantize: Schema.optional(Schema.Int),
  // How long the model took on the node, without the queue or the upload.
  ms: Schema.Int
})
export type ImageOutput = typeof ImageOutput.Type

// How many results a search job returns when it does not say, and the most it
// may ask for.
export const SearchDefaultLimit = 10
export const SearchMaxLimit = 20

export const SearchInput = Schema.Struct({
  task: Schema.Literal("search"),
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
  // The most results to return. When missing, the coordinator stores the
  // default in the input before the job is queued, so every node that runs
  // the job, and any re-run, is asked for the same number.
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SearchMaxLimit }))),
  // The search engine to use, such as "duckduckgo" or "brave". When missing,
  // any node that can search takes the job with its own engine. Otherwise
  // only nodes that list this engine do.
  engine: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)))
})
export type SearchInput = typeof SearchInput.Type

// One web page a search found.
export const SearchResult = Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(500)),
  url: Schema.String.check(Schema.isMaxLength(2_048), Schema.isPattern(/^https?:\/\/[^\s]+$/)),
  // The text the engine shows under the title. Can be empty.
  snippet: Schema.String.check(Schema.isMaxLength(1_000))
})
export type SearchResult = typeof SearchResult.Type

// What a finished search job returns: the results in the engine's order, best
// first. No results is a valid answer to a query nothing matches.
export const SearchOutput = Schema.Struct({
  task: Schema.Literal("search"),
  // The engine that actually ran.
  engine: Schema.String,
  results: Schema.Array(SearchResult).check(Schema.isMaxLength(SearchMaxLimit)),
  // How long the search took on the node.
  ms: Schema.Int
})
export type SearchOutput = typeof SearchOutput.Type

export const JobInput = Schema.Union([EchoInput, ImageInput, SearchInput])
export type JobInput = typeof JobInput.Type

export const JobOutput = Schema.Union([EchoOutput, ImageOutput, SearchOutput])
export type JobOutput = typeof JobOutput.Type

// A model a node can run, and for images the sizes it can make. For search,
// the name is the search engine.
export const ModelInfo = Schema.Struct({
  task: TaskKind,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  sizes: Schema.optional(Schema.Array(ImageSize).check(Schema.isMaxLength(50)))
})
export type ModelInfo = typeof ModelInfo.Type

// What a node says it can run. Jobs are only routed to nodes that list their
// task kind. An image job that names a model only goes to nodes that list that
// model for images, and a search job that names an engine only to nodes that
// list that engine for search.
export const Capabilities = Schema.Struct({
  tasks: Schema.Array(TaskKind),
  models: Schema.optional(Schema.Array(ModelInfo).check(Schema.isMaxLength(20))),
  // The machine, as shown on receipts: "Apple M2 Pro, 32 GB".
  device: Schema.optional(Schema.String.check(Schema.isMaxLength(200)))
})
export type Capabilities = typeof Capabilities.Type
