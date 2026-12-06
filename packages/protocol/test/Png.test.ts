import { expect, test } from "bun:test"
import * as Png from "../src/Png.ts"

test("a PNG written from pixels reads back the same", () => {
  const rgb = new Uint8Array(7 * 5 * 3).map((_, index) => (index * 37) % 256)
  const decoded = Png.decode(Png.encodeRgb(7, 5, rgb))
  expect(decoded?.width).toBe(7)
  expect(decoded?.height).toBe(5)
  for (let pixel = 0; pixel < 35; pixel++) {
    expect(Array.from(decoded!.rgba.subarray(pixel * 4, pixel * 4 + 4))).toEqual([
      rgb[pixel * 3]!,
      rgb[pixel * 3 + 1]!,
      rgb[pixel * 3 + 2]!,
      255
    ])
  }
})

test("PNGs written by an image library, with filtered rows and alpha, read back", async () => {
  const rgb = new Uint8Array(40 * 30 * 3).map((_, index) => (index * 7) % 251)
  const written = await new Bun.Image(Png.encodeRgb(40, 30, rgb)).resize(20, 15, { filter: "box" }).png().bytes()
  const decoded = Png.decode(written)
  expect(decoded?.width).toBe(20)
  expect(decoded?.height).toBe(15)
})

test("anything that is not a readable PNG is refused", () => {
  expect(Png.decode(new Uint8Array([1, 2, 3]))).toBeUndefined()
  const png = Png.encodeRgb(4, 4, new Uint8Array(48))
  expect(Png.decode(png.subarray(0, png.length - 20))).toBeUndefined()
})
