import { type JobOutput, Png } from "@impossible-mesh/protocol"
import { Effect, Schema } from "effect"

// What a result is compared by. Two nodes that run the same job should make
// results with the same fingerprint, or for images a near one.
export const EchoFingerprint = Schema.Struct({
  task: Schema.Literal("echo"),
  text: Schema.String
})

export const ImageFingerprint = Schema.Struct({
  task: Schema.Literal("image"),
  model: Schema.String,
  steps: Schema.Int,
  quantize: Schema.NullOr(Schema.Int),
  sha256: Schema.String,
  // A 64-bit perceptual hash, as 16 hex digits. Images that look alike have
  // hashes that differ in few bits, even when their bytes differ.
  phash: Schema.String
})

export const SearchFingerprint = Schema.Struct({
  task: Schema.Literal("search"),
  engine: Schema.String,
  // The result pages, best first.
  urls: Schema.Array(Schema.String)
})

// A LoRA is never trained twice to compare, so its fingerprint only names the
// file.
export const TrainFingerprint = Schema.Struct({
  task: Schema.Literal("train"),
  sha256: Schema.String
})

export const Fingerprint = Schema.Union([EchoFingerprint, ImageFingerprint, SearchFingerprint, TrainFingerprint])
export type Fingerprint = typeof Fingerprint.Type

export const decodeFingerprint = Schema.decodeUnknownEffect(Fingerprint)

// The known answer to a search canary: a site the results must include, such
// as "python.org" for a search for the Python language. The web changes, so a
// canary cannot know the whole list.
export const SearchFact = Schema.Struct({
  task: Schema.Literal("search"),
  host: Schema.String
})
export type SearchFact = typeof SearchFact.Type

// What a canary's result is judged against: a known answer, or the result two
// nodes agreed on.
export const Expected = Schema.Union([
  EchoFingerprint,
  ImageFingerprint,
  SearchFingerprint,
  TrainFingerprint,
  SearchFact
])
export type Expected = typeof Expected.Type

export const decodeExpected = Schema.decodeUnknownEffect(Expected)

// The image's bytes could not be decoded as a picture.
export class UndecodableImage extends Schema.TaggedError<UndecodableImage>()("UndecodableImage", {
  message: Schema.String
}) {}

// The side of the square the image is shrunk to before hashing.
const side = 32
// How many of the lowest frequencies in each direction make the hash.
const low = 8

// cosines[u][x] for the discrete cosine transform of a row of `side` samples.
const cosines = Array.from({ length: low }, (_, u) =>
  Float64Array.from({ length: side }, (_, x) => Math.cos(((2 * x + 1) * u * Math.PI) / (2 * side)))
)

// A perceptual hash of the image: shrink it to 32x32 grey, take the 8x8
// lowest frequencies of its cosine transform, and set a bit for each one above
// their median. Re-encoding, small noise and small changes in colour move few
// bits. A different picture moves about half of them.
export const perceptualHash = (bytes: Uint8Array): Effect.Effect<string, UndecodableImage> =>
  Effect.gen(function* () {
    const small = yield* Effect.tryPromise({
      // Shrinking with a box filter averages every source pixel, so the hash
      // depends on the whole image.
      try: () =>
        new Bun.Image(bytes, { maxPixels: 4_000_000 })
          .resize(side, side, { filter: "box" })
          .png({ compressionLevel: 0 })
          .bytes(),
      catch: (error) =>
        new UndecodableImage({ message: `The image could not be decoded: ${(error as Error).message ?? error}` })
    })
    const decoded = Png.decode(small)
    if (decoded === undefined || decoded.width !== side || decoded.height !== side) {
      return yield* new UndecodableImage({ message: "The image could not be shrunk for hashing" })
    }
    const grey = new Float64Array(side * side)
    for (let pixel = 0; pixel < side * side; pixel++) {
      const r = decoded.rgba[pixel * 4]!
      const g = decoded.rgba[pixel * 4 + 1]!
      const b = decoded.rgba[pixel * 4 + 2]!
      grey[pixel] = 0.299 * r + 0.587 * g + 0.114 * b
    }
    const coefficients: Array<number> = []
    for (let v = 0; v < low; v++) {
      for (let u = 0; u < low; u++) {
        let sum = 0
        for (let y = 0; y < side; y++) {
          const cy = cosines[v]![y]!
          for (let x = 0; x < side; x++) {
            sum += grey[y * side + x]! * cosines[u]![x]! * cy
          }
        }
        coefficients.push(sum)
      }
    }
    // The first coefficient is the average brightness, far larger than the
    // rest, so it is left out of the median.
    const sorted = coefficients.slice(1).sort((a, b) => a - b)
    const median = (sorted[31]! + sorted[32]!) / 2
    let hash = 0n
    for (const coefficient of coefficients) {
      hash = (hash << 1n) | (coefficient > median ? 1n : 0n)
    }
    return hash.toString(16).padStart(16, "0")
  })

// How many bits two perceptual hashes differ in, out of 64.
export const hashDistance = (a: string, b: string): number => {
  let diff = BigInt(`0x${a}`) ^ BigInt(`0x${b}`)
  let bits = 0
  while (diff > 0n) {
    bits += Number(diff & 1n)
    diff >>= 1n
  }
  return bits
}

// The fingerprint of a result. An image's comes from its bytes, which the
// coordinator has already checked against the output.
export const fingerprintOf = (
  output: JobOutput,
  image: Uint8Array | undefined
): Effect.Effect<Fingerprint, UndecodableImage> => {
  switch (output.task) {
    case "echo":
      return Effect.succeed({ task: "echo", text: output.text })
    case "image":
      if (image === undefined) {
        return Effect.fail(new UndecodableImage({ message: "The result has no image" }))
      }
      return Effect.map(perceptualHash(image), (phash) => ({
        task: "image",
        model: output.model,
        steps: output.steps,
        quantize: output.quantize ?? null,
        sha256: output.image.sha256,
        phash
      }))
    case "search":
      return Effect.succeed({
        task: "search",
        engine: output.engine,
        urls: output.results.map((result) => result.url)
      })
    case "train":
      return Effect.succeed({ task: "train", sha256: output.lora.sha256 })
  }
}

export interface Comparison {
  readonly agree: boolean
  // What was compared, in words, for the check's record.
  readonly detail: string
}

// How close two results must be to count as the same.
export interface Tolerance {
  // How many of the 64 bits of their perceptual hashes two images may differ
  // in.
  readonly imageMatchBits: number
  // The share of the shorter of two search result lists, in percent, that the
  // other must also hold.
  readonly searchMatchPercent: number
}

const quantizeLabel = (bits: number | null) => (bits === null ? "unquantized" : `${bits}-bit`)

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ""
  }
}

// Whether a result matches a reference.
export const compare = (result: Fingerprint, reference: Fingerprint, tolerance: Tolerance): Comparison => {
  const mismatch = { agree: false, detail: `The result is ${result.task}, the reference ${reference.task}` }
  switch (result.task) {
    case "echo": {
      if (reference.task !== "echo") return mismatch
      const agree = result.text === reference.text
      return { agree, detail: agree ? "The text matches" : "The text differs" }
    }
    case "image": {
      if (reference.task !== "image") return mismatch
      if (result.model !== reference.model || result.steps !== reference.steps) {
        return {
          agree: false,
          detail: `Made with ${result.model} in ${result.steps} steps, the reference with ${reference.model} in ${reference.steps}`
        }
      }
      if (result.sha256 === reference.sha256) {
        return { agree: true, detail: "The image is identical to the reference" }
      }
      const bits = hashDistance(result.phash, reference.phash)
      const quantized =
        result.quantize === reference.quantize
          ? ""
          : ` (${quantizeLabel(result.quantize)} against ${quantizeLabel(reference.quantize)})`
      const agree = bits <= tolerance.imageMatchBits
      return {
        agree,
        detail: `${bits} of 64 bits of the perceptual hash differ from the reference${quantized}, ${agree ? "within" : "over"} the ${tolerance.imageMatchBits} allowed`
      }
    }
    case "search": {
      if (reference.task !== "search") return mismatch
      if (result.engine !== reference.engine) {
        return { agree: false, detail: `Searched with ${result.engine}, the reference with ${reference.engine}` }
      }
      if (result.urls.length === 0 || reference.urls.length === 0) {
        const agree = result.urls.length === reference.urls.length
        return {
          agree,
          detail: agree
            ? "Neither found anything"
            : `${result.urls.length} results against ${reference.urls.length} in the reference`
        }
      }
      const shorter = Math.min(result.urls.length, reference.urls.length)
      const listed = new Set(reference.urls)
      const shared = result.urls.filter((url) => listed.has(url)).length
      const agree = shared * 100 >= shorter * tolerance.searchMatchPercent
      return {
        agree,
        detail: `${shared} of ${shorter} results are also in the reference, ${agree ? "at least" : "under"} the ${tolerance.searchMatchPercent}% needed`
      }
    }
    case "train": {
      if (reference.task !== "train") return mismatch
      const agree = result.sha256 === reference.sha256
      return { agree, detail: agree ? "The LoRA file is identical" : "The LoRA file differs" }
    }
  }
}

// Whether a canary's result is its known answer. A search canary with no
// results cannot tell, since an engine can come back empty for reasons of its
// own, so it is neither passed nor failed.
export const judgeCanary = (
  result: Fingerprint,
  expected: Expected,
  tolerance: Tolerance
): Comparison & { readonly conclusive: boolean } => {
  if ("host" in expected) {
    if (result.task !== "search") {
      return { agree: false, conclusive: true, detail: `The result is ${result.task}, not search` }
    }
    if (result.urls.length === 0) {
      return { agree: false, conclusive: false, detail: "No results, so the canary cannot tell" }
    }
    const site = expected.host.toLowerCase()
    const found = result.urls.some((url) => {
      const host = hostOf(url)
      return host === site || host.endsWith(`.${site}`)
    })
    return {
      agree: found,
      conclusive: true,
      detail: found
        ? `The results include ${expected.host}`
        : `None of the ${result.urls.length} results is on ${expected.host}`
    }
  }
  return { ...compare(result, expected, tolerance), conclusive: true }
}
