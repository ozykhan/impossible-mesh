import { deflateSync, inflateSync } from "node:zlib"

// Just enough PNG to write a picture from raw pixels and to read back the
// small 8-bit pictures that image libraries write. It does not read interlaced
// or 16-bit files, or palettes.

const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const chunk = (type: string, data: Uint8Array): Uint8Array => {
  const body = new Uint8Array(4 + data.length)
  body.set(encoder.encode(type), 0)
  body.set(data, 4)
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length)
  out.set(body, 4)
  view.setUint32(8 + data.length, Bun.hash.crc32(body))
  return out
}

// An 8-bit RGB PNG. `rgb` holds three bytes for each pixel, row by row.
export const encodeRgb = (width: number, height: number, rgb: Uint8Array): Uint8Array => {
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header.set([8, 2, 0, 0, 0], 8) // 8 bits per channel, RGB, no interlacing
  // Each row starts with its filter type, 0 for none.
  const stride = width * 3
  const rows = new Uint8Array(height * (1 + stride))
  for (let row = 0; row < height; row++) {
    rows.set(rgb.subarray(row * stride, (row + 1) * stride), row * (1 + stride) + 1)
  }
  const parts = [
    new Uint8Array(signature),
    chunk("IHDR", header),
    chunk("IDAT", new Uint8Array(deflateSync(rows))),
    chunk("IEND", new Uint8Array(0))
  ]
  const png = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    png.set(part, offset)
    offset += part.length
  }
  return png
}

export interface Decoded {
  readonly width: number
  readonly height: number
  // Four bytes for each pixel, row by row: red, green, blue and alpha.
  readonly rgba: Uint8Array
}

// The samples in a pixel, by PNG colour type.
const channelsOf: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 }

const paeth = (left: number, up: number, upLeft: number) => {
  const estimate = left + up - upLeft
  const toLeft = Math.abs(estimate - left)
  const toUp = Math.abs(estimate - up)
  const toUpLeft = Math.abs(estimate - upLeft)
  return toLeft <= toUp && toLeft <= toUpLeft ? left : toUp <= toUpLeft ? up : upLeft
}

// The pixels of an 8-bit greyscale or RGB PNG, with or without alpha. Returns
// undefined for anything else, or for a damaged file.
export const decode = (bytes: Uint8Array): Decoded | undefined => {
  if (bytes.length < 8 || signature.some((byte, index) => bytes[index] !== byte)) {
    return undefined
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let width = 0
  let height = 0
  let channels = 0
  const data: Array<Uint8Array> = []
  let at = 8
  while (at + 12 <= bytes.length) {
    const length = view.getUint32(at)
    const type = decoder.decode(bytes.subarray(at + 4, at + 8))
    const body = bytes.subarray(at + 8, at + 8 + length)
    if (body.length !== length) return undefined
    if (type === "IHDR") {
      width = view.getUint32(at + 8)
      height = view.getUint32(at + 12)
      const depth = body[8]
      const colourType = body[9] ?? -1
      const interlaced = body[12]
      channels = channelsOf[colourType] ?? 0
      if (depth !== 8 || channels === 0 || interlaced !== 0) return undefined
    } else if (type === "IDAT") {
      data.push(body)
    } else if (type === "IEND") {
      break
    }
    at += 12 + length
  }
  if (width === 0 || height === 0 || data.length === 0) return undefined

  let raw: Uint8Array
  try {
    const joined = new Uint8Array(data.reduce((total, part) => total + part.length, 0))
    let offset = 0
    for (const part of data) {
      joined.set(part, offset)
      offset += part.length
    }
    raw = new Uint8Array(inflateSync(joined))
  } catch {
    return undefined
  }
  const stride = width * channels
  if (raw.length < height * (1 + stride)) return undefined

  // Undo each row's filter, in place, against the row above.
  const pixels = new Uint8Array(height * stride)
  for (let row = 0; row < height; row++) {
    const filter = raw[row * (1 + stride)]
    const line = raw.subarray(row * (1 + stride) + 1, (row + 1) * (1 + stride))
    const out = pixels.subarray(row * stride, (row + 1) * stride)
    const above = row === 0 ? undefined : pixels.subarray((row - 1) * stride, row * stride)
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? out[i - channels]! : 0
      const up = above?.[i] ?? 0
      const upLeft = above !== undefined && i >= channels ? above[i - channels]! : 0
      const value = line[i]!
      switch (filter) {
        case 0:
          out[i] = value
          break
        case 1:
          out[i] = value + left
          break
        case 2:
          out[i] = value + up
          break
        case 3:
          out[i] = value + ((left + up) >> 1)
          break
        case 4:
          out[i] = value + paeth(left, up, upLeft)
          break
        default:
          return undefined
      }
    }
  }

  const rgba = new Uint8Array(width * height * 4)
  for (let pixel = 0; pixel < width * height; pixel++) {
    const from = pixel * channels
    const grey = channels <= 2
    const r = pixels[from]!
    rgba[pixel * 4] = r
    rgba[pixel * 4 + 1] = grey ? r : pixels[from + 1]!
    rgba[pixel * 4 + 2] = grey ? r : pixels[from + 2]!
    rgba[pixel * 4 + 3] = channels === 2 ? pixels[from + 1]! : channels === 4 ? pixels[from + 3]! : 255
  }
  return { width, height, rgba }
}
