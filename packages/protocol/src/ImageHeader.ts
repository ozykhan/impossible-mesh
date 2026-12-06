import type { ImageMime } from "./Task.ts"

// What an image file says about itself in its first bytes. Reading the header
// is enough to check the format and the size without decoding the pixels.
export interface ImageHeader {
  readonly mime: ImageMime
  readonly width: number
  readonly height: number
}

const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>, at = 0) =>
  bytes.length >= at + prefix.length && prefix.every((byte, index) => bytes[at + index] === byte)

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0))

const uint16be = (bytes: Uint8Array, at: number) => (bytes[at]! << 8) | bytes[at + 1]!
const uint16le = (bytes: Uint8Array, at: number) => bytes[at]! | (bytes[at + 1]! << 8)
const uint24le = (bytes: Uint8Array, at: number) => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16)
const uint32be = (bytes: Uint8Array, at: number) => (uint16be(bytes, at) << 16) + uint16be(bytes, at + 2)

// PNG: the signature, then the IHDR chunk with the width and height.
const png = (bytes: Uint8Array): ImageHeader | undefined => {
  if (!startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) || !startsWith(bytes, ascii("IHDR"), 12)) {
    return undefined
  }
  if (bytes.length < 24) return undefined
  return { mime: "image/png", width: uint32be(bytes, 16), height: uint32be(bytes, 20) }
}

// The JPEG markers that start a frame and carry its size.
const startOfFrame = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

// JPEG: walk the markers until the start of the frame.
const jpeg = (bytes: Uint8Array): ImageHeader | undefined => {
  if (!startsWith(bytes, [0xff, 0xd8])) return undefined
  let at = 2
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    const marker = bytes[at + 1]!
    if (marker === 0xff) {
      at += 1
      continue
    }
    // Markers without a length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      at += 2
      continue
    }
    const length = uint16be(bytes, at + 2)
    if (startOfFrame.has(marker)) {
      if (at + 9 > bytes.length) return undefined
      return { mime: "image/jpeg", height: uint16be(bytes, at + 5), width: uint16be(bytes, at + 7) }
    }
    at += 2 + length
  }
  return undefined
}

// WebP: a RIFF file whose first chunk is lossy, lossless or extended.
const webp = (bytes: Uint8Array): ImageHeader | undefined => {
  if (!startsWith(bytes, ascii("RIFF")) || !startsWith(bytes, ascii("WEBP"), 8) || bytes.length < 30) {
    return undefined
  }
  if (startsWith(bytes, ascii("VP8 "), 12) && startsWith(bytes, [0x9d, 0x01, 0x2a], 23)) {
    return { mime: "image/webp", width: uint16le(bytes, 26) & 0x3fff, height: uint16le(bytes, 28) & 0x3fff }
  }
  if (startsWith(bytes, ascii("VP8L"), 12) && bytes[20] === 0x2f) {
    const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)
    return { mime: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (startsWith(bytes, ascii("VP8X"), 12)) {
    return { mime: "image/webp", width: uint24le(bytes, 24) + 1, height: uint24le(bytes, 27) + 1 }
  }
  return undefined
}

// The format and size of a PNG, JPEG or WebP image, or undefined when the
// bytes are none of those.
export const read = (bytes: Uint8Array): ImageHeader | undefined => png(bytes) ?? jpeg(bytes) ?? webp(bytes)

// A crude check for a blank image: one with almost nothing in it compresses to
// almost nothing. A real picture takes far more than a byte for every 64
// pixels, and a single flat colour far less.
export const looksBlank = (header: Pick<ImageHeader, "width" | "height">, bytes: number): boolean =>
  bytes < (header.width * header.height) / 64
