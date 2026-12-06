import { expect, test } from "bun:test"
import { Effect } from "effect"
import { compare, type Fingerprint, hashDistance, judgeCanary, perceptualHash } from "../src/Fingerprint.ts"
import { makePicture, makePng } from "./support.ts"

const tolerance = { imageMatchBits: 16, searchMatchPercent: 50 }
const hash = (bytes: Uint8Array) => Effect.runPromise(perceptualHash(bytes))

test("the same picture hashes the same, however it is encoded", async () => {
  const picture = makePicture(512, 512, 7)
  const original = await hash(picture)
  expect(original).toMatch(/^[0-9a-f]{16}$/)
  expect(hashDistance(original, await hash(picture))).toBe(0)
  const jpeg = await new Bun.Image(picture).jpeg({ quality: 70 }).bytes()
  expect(hashDistance(original, await hash(jpeg))).toBeLessThanOrEqual(4)
  const webp = await new Bun.Image(picture).webp({ quality: 70 }).bytes()
  expect(hashDistance(original, await hash(webp))).toBeLessThanOrEqual(4)
})

test("a picture that drifted a little stays close, and another picture or noise is far", async () => {
  const original = await hash(makePicture(512, 512, 7))
  expect(hashDistance(original, await hash(makePicture(512, 512, 7, 0.1)))).toBeLessThanOrEqual(8)
  for (const seed of [8, 9, 10]) {
    expect(hashDistance(original, await hash(makePicture(512, 512, seed)))).toBeGreaterThan(16)
  }
  expect(hashDistance(original, await hash(makePng(512, 512)))).toBeGreaterThan(16)
})

test("bytes that are not an image cannot be hashed", async () => {
  const result = await Effect.runPromise(Effect.result(perceptualHash(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))))
  expect(result._tag).toBe("Failure")
})

const image = (phash: string, extra: Partial<Extract<Fingerprint, { task: "image" }>> = {}): Fingerprint => ({
  task: "image",
  model: "flux2-klein-4b",
  steps: 4,
  quantize: null,
  sha256: phash.repeat(4),
  phash,
  ...extra
})

test("images agree when their hashes are close and they were made the same way", () => {
  expect(compare(image("0000000000000000"), image("000000000000ffff"), tolerance).agree).toBe(true)
  expect(compare(image("0000000000000000"), image("00000000001fffff"), tolerance).agree).toBe(false)
  const otherModel = compare(image("0000000000000000"), image("0000000000000000", { model: "other" }), tolerance)
  expect(otherModel.agree).toBe(false)
  expect(otherModel.detail).toContain("other")
  const quantized = compare(image("0000000000000000"), image("000000000000000f", { quantize: 8 }), tolerance)
  expect(quantized).toEqual({
    agree: true,
    detail:
      "4 of 64 bits of the perceptual hash differ from the reference (unquantized against 8-bit), within the 16 allowed"
  })
})

test("echo agrees only on the same text", () => {
  expect(compare({ task: "echo", text: "a" }, { task: "echo", text: "a" }, tolerance).agree).toBe(true)
  expect(compare({ task: "echo", text: "a" }, { task: "echo", text: "b" }, tolerance).agree).toBe(false)
  expect(compare({ task: "echo", text: "a" }, image("0000000000000000"), tolerance).agree).toBe(false)
})

const search = (urls: ReadonlyArray<string>, engine = "duckduckgo"): Fingerprint => ({ task: "search", engine, urls })

test("searches agree when enough of the shorter list is in the other", () => {
  const ten = Array.from({ length: 10 }, (_, index) => `https://site${index}.org/`)
  expect(compare(search(ten), search(ten.slice(0, 5)), tolerance).agree).toBe(true)
  expect(
    compare(search(ten.slice(0, 4)), search([...ten.slice(2, 4), "https://x.org/", "https://y.org/"]), tolerance)
  ).toEqual({ agree: true, detail: "2 of 4 results are also in the reference, at least the 50% needed" })
  expect(
    compare(search(ten.slice(0, 4)), search(["https://x.org/", ten[0]!, "https://y.org/", "https://z.org/"]), tolerance)
      .agree
  ).toBe(false)
  expect(compare(search([]), search([]), tolerance).agree).toBe(true)
  expect(compare(search([]), search(ten), tolerance).agree).toBe(false)
  expect(compare(search(ten), search(ten, "brave"), tolerance).agree).toBe(false)
})

test("a search canary passes when a result is on the site it knows", () => {
  const fact = { task: "search", host: "python.org" } as const
  expect(judgeCanary(search(["https://www.python.org/", "https://example.com/"]), fact, tolerance)).toMatchObject({
    agree: true,
    conclusive: true
  })
  expect(
    judgeCanary(search(["https://notpython.org/", "https://python.org.evil.com/"]), fact, tolerance)
  ).toMatchObject({ agree: false, conclusive: true })
  // An engine can come back empty for reasons of its own, so that proves nothing.
  expect(judgeCanary(search([]), fact, tolerance)).toMatchObject({ conclusive: false })
})
