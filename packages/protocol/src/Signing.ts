import { Effect, Result } from "effect"
import { type CryptoError, Digest, Signature } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import type { JobId, NodeId, Sha256Hex, SignatureText } from "./Ids.ts"

const encoder = new TextEncoder()

// JSON with object keys sorted, so the same value always hashes the same no
// matter which side produced it.
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>
    const fields = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    return `{${fields.join(",")}}`
  }
  return JSON.stringify(value)
}

export const hashOutput = Effect.fnUntraced(function* (
  output: unknown
): Effect.fn.Return<Sha256Hex, never, Digest.Digest> {
  const digest = yield* Digest.Digest
  return yield* digest.digestHex(Digest.sha256, encoder.encode(canonicalJson(output)))
})

// The exact bytes each signature covers. The prefix stops a signature made for
// one purpose from being replayed for another.
export const pollMessage = (timestamp: number): Uint8Array => encoder.encode(`impossible-mesh/poll/v1\n${timestamp}`)

export const apiKeyMessage = (timestamp: number): Uint8Array =>
  encoder.encode(`impossible-mesh/api-key/v1\n${timestamp}`)

export const resultMessage = (jobId: JobId, outputHash: Sha256Hex): Uint8Array =>
  encoder.encode(`impossible-mesh/result/v1\n${jobId}\n${outputHash}`)

export const nodeIdOf = Effect.fnUntraced(function* (publicKey: Signature.PublicKey<Signature.Ed25519>) {
  const bytes = yield* Signature.toBytes(publicKey)
  return Base64Url.encode(bytes) as NodeId
})

export const sign = Effect.fnUntraced(function* (
  privateKey: Signature.PrivateKey<Signature.Ed25519>,
  message: Uint8Array
): Effect.fn.Return<SignatureText, CryptoError.CryptoError, Signature.Signature> {
  const signature = yield* Signature.Signature
  const bytes = yield* signature.sign(privateKey, message)
  return Base64Url.encode(bytes)
})

// True only when `signatureText` is the node's signature over `message`. A
// malformed id or signature is simply not valid.
export const verify = Effect.fnUntraced(function* (nodeId: NodeId, signatureText: string, message: Uint8Array) {
  const signature = yield* Signature.Signature
  const keyBytes = Base64Url.decode(nodeId)
  const signatureBytes = Base64Url.decode(signatureText)
  if (Result.isFailure(keyBytes) || Result.isFailure(signatureBytes)) {
    return false
  }
  return yield* Signature.publicKey(Signature.ed25519, keyBytes.success).pipe(
    Effect.flatMap((publicKey) => signature.verify(publicKey, signatureBytes.success, message)),
    Effect.orElseSucceed(() => false)
  )
})
