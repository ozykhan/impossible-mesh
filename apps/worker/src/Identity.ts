import { homedir } from "node:os"
import { type NodeId, Signing } from "@impossible-mesh/protocol"
import { Config, Context, Effect, FileSystem, Layer, Path, Result } from "effect"
import { Signature } from "effect/crypto"
import { Base64Url } from "effect/encoding"

// The worker's own keypair. The public key is the node's identity, so keeping
// the key file keeps the node's history across restarts. Nobody issues it: the
// worker makes one the first time it starts.
export class Identity extends Context.Service<
  Identity,
  {
    readonly nodeId: NodeId
    readonly privateKey: Signature.PrivateKey<Signature.Ed25519>
  }
>()("@impossible-mesh/worker/Identity") {
  static readonly layer = Layer.effect(
    Identity,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const signature = yield* Signature.Signature

      const keyFile = yield* Config.String("WORKER_KEY_FILE").pipe(
        Config.withDefault(path.join(homedir(), ".impossible-mesh", "worker-key"))
      )

      // The key file holds the 32-byte Ed25519 seed, base64url encoded.
      const load = Effect.gen(function* () {
        const seed = Base64Url.decode((yield* fs.readFileString(keyFile)).trim())
        if (Result.isFailure(seed)) {
          return yield* Effect.die(new Error(`${keyFile} is not a valid worker key`))
        }
        return yield* Signature.privateKey(Signature.ed25519, seed.success)
      })

      const create = Effect.gen(function* () {
        const { privateKey } = yield* signature.generateKeyPair(Signature.ed25519)
        yield* fs.makeDirectory(path.dirname(keyFile), { recursive: true })
        yield* fs.writeFileString(keyFile, `${Base64Url.encode(yield* Signature.toBytes(privateKey))}\n`, {
          mode: 0o600
        })
        yield* Effect.logInfo(`created a new worker key at ${keyFile}`)
        return privateKey
      })

      const privateKey = yield* (yield* fs.exists(keyFile)) ? load : create
      const nodeId = yield* Signing.nodeIdOf(yield* signature.publicKeyOf(privateKey))
      yield* Effect.logInfo(`node id ${nodeId}`)

      return Identity.of({ nodeId, privateKey })
    }).pipe(Effect.orDie)
  )
}
