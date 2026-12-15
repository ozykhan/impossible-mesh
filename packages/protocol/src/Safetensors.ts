// Reading safetensors files, the format LoRAs are saved in: an 8-byte
// little-endian header length, a JSON header that lists each tensor's dtype,
// shape and byte range, then the tensors' data.
// https://github.com/huggingface/safetensors

export interface Tensor {
  readonly name: string
  readonly dtype: string
  readonly shape: ReadonlyArray<number>
  // The tensor's bytes, as offsets into the whole file.
  readonly begin: number
  readonly end: number
}

export interface Parsed {
  readonly tensors: ReadonlyArray<Tensor>
  readonly metadata: Readonly<Record<string, string>>
}

const bytesPerValue: Readonly<Record<string, number>> = { F32: 4, F16: 2, BF16: 2 }

// The largest header a LoRA could need. Anything bigger is not one.
const maxHeaderBytes = 16 * 1024 * 1024

// The tensors listed in a safetensors file, or what is wrong with it.
export const parse = (bytes: Uint8Array): Parsed | string => {
  if (bytes.length < 8) {
    return "The file is too short to be safetensors"
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const headerLength = Number(view.getBigUint64(0, true))
  if (headerLength < 2 || headerLength > maxHeaderBytes || 8 + headerLength > bytes.length) {
    return "The file's header length is not possible"
  }
  let header: unknown
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength)))
  } catch {
    return "The file's header is not JSON"
  }
  if (typeof header !== "object" || header === null || Array.isArray(header)) {
    return "The file's header is not a JSON object"
  }
  const dataStart = 8 + headerLength
  const tensors: Array<Tensor> = []
  let metadata: Record<string, string> = {}
  for (const [name, entry] of Object.entries(header)) {
    if (name === "__metadata__") {
      metadata = typeof entry === "object" && entry !== null ? (entry as Record<string, string>) : {}
      continue
    }
    if (typeof entry !== "object" || entry === null) {
      return `The tensor ${name} has no description`
    }
    const { dtype, shape, data_offsets } = entry as { dtype?: unknown; shape?: unknown; data_offsets?: unknown }
    if (
      typeof dtype !== "string" ||
      !Array.isArray(shape) ||
      !shape.every((side) => Number.isInteger(side) && side >= 0) ||
      !Array.isArray(data_offsets) ||
      data_offsets.length !== 2 ||
      !data_offsets.every((offset) => Number.isInteger(offset) && offset >= 0)
    ) {
      return `The tensor ${name} is not described properly`
    }
    const [begin, end] = data_offsets as [number, number]
    if (begin > end || dataStart + end > bytes.length) {
      return `The tensor ${name} lies outside the file`
    }
    const size = bytesPerValue[dtype]
    if (size !== undefined && (shape as Array<number>).reduce((a, b) => a * b, 1) * size !== end - begin) {
      return `The tensor ${name} does not have as many bytes as its shape needs`
    }
    tensors.push({ name, dtype, shape: shape as Array<number>, begin: dataStart + begin, end: dataStart + end })
  }
  return { tensors, metadata }
}

// What a tensor's values hold: whether any is NaN or infinite, and whether
// any is not zero.
const scan = (bytes: Uint8Array, tensor: Tensor): { readonly finite: boolean; readonly nonZero: boolean } => {
  // A copy, so the values are aligned for a typed array view.
  const copy = bytes.slice(tensor.begin, tensor.end)
  let finite = true
  let nonZero = false
  if (tensor.dtype === "F32") {
    for (const bits of new Uint32Array(copy.buffer)) {
      if ((bits & 0x7f800000) === 0x7f800000) finite = false
      if ((bits & 0x7fffffff) !== 0) nonZero = true
    }
  } else {
    // F16 keeps 5 exponent bits, BF16 8.
    const exponent = tensor.dtype === "F16" ? 0x7c00 : 0x7f80
    for (const bits of new Uint16Array(copy.buffer)) {
      if ((bits & exponent) === exponent) finite = false
      if ((bits & 0x7fff) !== 0) nonZero = true
    }
  }
  return { finite, nonZero }
}

export interface LoraFacts {
  readonly rank: number
  // How many layers it adapts: pairs of A and B matrices.
  readonly layers: number
  // How many of those still have a B matrix of zeros, as training starts
  // them. A layer whose B is all zeros changes nothing.
  readonly untrainedLayers: number
}

// Checks that a file is a LoRA as mflux saves it and that it was trained:
// pairs of `<layer>.lora_A.weight` (rank x in) and `<layer>.lora_B.weight`
// (out x rank) of one rank, in 32 or 16-bit floats, with no NaN or infinite
// values. mflux starts every B matrix at zero, so a file whose B matrices are
// all still zero was never trained. Returns what is wrong, or what the file is.
export const checkLora = (bytes: Uint8Array): LoraFacts | string => {
  const parsed = parse(bytes)
  if (typeof parsed === "string") {
    return parsed
  }
  if (parsed.tensors.length === 0) {
    return "The file holds no tensors"
  }
  const layers = new Map<string, { a?: Tensor; b?: Tensor }>()
  for (const tensor of parsed.tensors) {
    const match = /^(.+)\.lora_([AB])\.weight$/.exec(tensor.name)
    if (match === null) {
      return `${tensor.name} is not a LoRA matrix`
    }
    if (bytesPerValue[tensor.dtype] === undefined) {
      return `${tensor.name} is ${tensor.dtype}, not 32 or 16-bit floats`
    }
    if (tensor.shape.length !== 2) {
      return `${tensor.name} is not a matrix`
    }
    const layer = layers.get(match[1]!) ?? {}
    layers.set(match[1]!, match[2] === "A" ? { ...layer, a: tensor } : { ...layer, b: tensor })
  }
  let rank: number | undefined
  let untrainedLayers = 0
  for (const [name, { a, b }] of layers) {
    if (a === undefined || b === undefined) {
      return `${name} has only one of its two LoRA matrices`
    }
    const layerRank = a.shape[0]!
    if (b.shape[1] !== layerRank) {
      return `${name}'s matrices do not fit together: A is ${a.shape.join("x")}, B is ${b.shape.join("x")}`
    }
    if (rank !== undefined && layerRank !== rank) {
      return `${name} has rank ${layerRank}, but other layers have rank ${rank}`
    }
    rank = layerRank
    for (const tensor of [a, b]) {
      const values = scan(bytes, tensor)
      if (!values.finite) {
        return `${tensor.name} holds NaN or infinite values`
      }
      if (tensor === b && !values.nonZero) {
        untrainedLayers += 1
      }
    }
  }
  if (rank === undefined || rank < 1) {
    return "The LoRA has no rank"
  }
  if (untrainedLayers === layers.size) {
    return "Every B matrix is still zero, so the LoRA was never trained"
  }
  return { rank, layers: layers.size, untrainedLayers }
}

// Writes a safetensors file. Used to make LoRAs in tests and stand-ins.
export const write = (
  tensors: ReadonlyArray<{
    readonly name: string
    readonly shape: ReadonlyArray<number>
    readonly values: Float32Array
  }>,
  metadata: Readonly<Record<string, string>> = {}
): Uint8Array => {
  const header: Record<string, unknown> = { __metadata__: metadata }
  let offset = 0
  for (const tensor of tensors) {
    header[tensor.name] = {
      dtype: "F32",
      shape: tensor.shape,
      data_offsets: [offset, offset + tensor.values.byteLength]
    }
    offset += tensor.values.byteLength
  }
  let json = JSON.stringify(header)
  // Pad the header so the data starts on an 8-byte boundary, as the format
  // recommends.
  json += " ".repeat((8 - ((8 + json.length) % 8)) % 8)
  const headerBytes = new TextEncoder().encode(json)
  const out = new Uint8Array(8 + headerBytes.length + offset)
  new DataView(out.buffer).setBigUint64(0, BigInt(headerBytes.length), true)
  out.set(headerBytes, 8)
  let at = 8 + headerBytes.length
  for (const tensor of tensors) {
    out.set(new Uint8Array(tensor.values.buffer, tensor.values.byteOffset, tensor.values.byteLength), at)
    at += tensor.values.byteLength
  }
  return out
}
