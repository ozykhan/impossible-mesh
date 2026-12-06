import { expect, test } from "bun:test"
import { ImageHeader } from "../src/index.ts"

// The first bytes of 320x200 images saved by Pillow: as much of each file as
// the header needs.
const fixtures = {
  png: "iVBORw0KGgoAAAANSUhEUgAAAUAAAADICAIAAAAWZq/8",
  jpeg: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCADIAUADASI=",
  webpLossy: "UklGRsYAAABXRUJQVlA4ILoAAABwEQCdASpAAcgA",
  webpLossless: "UklGRiQAAABXRUJQVlA4TBgAAAAvP8ExAAdQjyLX",
  webpExtended: "UklGRtwAAABXRUJQVlA4WAoAAAAQAAAAPwEAxwAA"
}

const bytes = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))

test("reads the format and size of PNG, JPEG and WebP images", () => {
  expect(ImageHeader.read(bytes(fixtures.png))).toEqual({ mime: "image/png", width: 320, height: 200 })
  expect(ImageHeader.read(bytes(fixtures.jpeg))).toEqual({ mime: "image/jpeg", width: 320, height: 200 })
  for (const webp of [fixtures.webpLossy, fixtures.webpLossless, fixtures.webpExtended]) {
    expect(ImageHeader.read(bytes(webp))).toEqual({ mime: "image/webp", width: 320, height: 200 })
  }
})

test("anything else is not an image", () => {
  expect(ImageHeader.read(new TextEncoder().encode("GIF89a, or just some text"))).toBeUndefined()
  expect(ImageHeader.read(new Uint8Array(0))).toBeUndefined()
  expect(ImageHeader.read(bytes(fixtures.png).subarray(0, 20))).toBeUndefined()
})

test("an image that compresses to almost nothing looks blank", () => {
  const size = { width: 1024, height: 1024 }
  expect(ImageHeader.looksBlank(size, 4_000)).toBe(true)
  expect(ImageHeader.looksBlank(size, 400_000)).toBe(false)
})
