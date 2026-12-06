import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Digest, SecureRandom, Signature } from "effect/crypto"
import type { JobId } from "../src/Ids.ts"
import * as Signing from "../src/Signing.ts"

const CryptoLive = Layer.mergeAll(Signature.layerWebCrypto, Digest.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto)
)

const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof CryptoLive>>) =>
  effect.pipe(Effect.provide(CryptoLive), Effect.runPromise)

const makeKeys = Effect.gen(function* () {
  const signature = yield* Signature.Signature
  const { privateKey, publicKey } = yield* signature.generateKeyPair(Signature.ed25519)
  return { privateKey, nodeId: yield* Signing.nodeIdOf(publicKey) }
})

test("canonical JSON does not depend on key order", () => {
  expect(Signing.canonicalJson({ b: 1, a: [{ d: null, c: "x" }] })).toBe('{"a":[{"c":"x","d":null}],"b":1}')
  expect(Signing.canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}')
})

test("the same output hashes the same however its keys are ordered", () =>
  run(
    Effect.gen(function* () {
      const first = yield* Signing.hashOutput({ task: "echo", text: "hi" })
      const second = yield* Signing.hashOutput({ text: "hi", task: "echo" })
      expect(first).toBe(second)
      expect(first).toMatch(/^[0-9a-f]{64}$/)
      expect(yield* Signing.hashOutput({ task: "echo", text: "bye" })).not.toBe(first)
    })
  ))

test("a signature verifies only for its own node and message", () =>
  run(
    Effect.gen(function* () {
      const node = yield* makeKeys
      const other = yield* makeKeys
      const jobId = "0b5b2c1e-5a0e-4f6e-9d7a-2f3c4d5e6f70" as JobId
      const message = Signing.resultMessage(jobId, yield* Signing.hashOutput({ task: "echo", text: "hi" }))
      const signature = yield* Signing.sign(node.privateKey, message)

      expect(node.nodeId).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(yield* Signing.verify(node.nodeId, signature, message)).toBe(true)
      expect(yield* Signing.verify(other.nodeId, signature, message)).toBe(false)
      expect(yield* Signing.verify(node.nodeId, signature, Signing.pollMessage(1))).toBe(false)
    })
  ))

test("a malformed node id or signature is not valid", () =>
  run(
    Effect.gen(function* () {
      const node = yield* makeKeys
      const message = Signing.pollMessage(1)
      const signature = yield* Signing.sign(node.privateKey, message)

      expect(yield* Signing.verify(node.nodeId, "not base64url!", message)).toBe(false)
      expect(yield* Signing.verify(node.nodeId, "c2hvcnQ", message)).toBe(false)
      expect(yield* Signing.verify("c2hvcnQ" as typeof node.nodeId, signature, message)).toBe(false)
    })
  ))
