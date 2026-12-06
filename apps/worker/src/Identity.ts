import type { NodeId } from "@impossible-mesh/protocol"
import { Context, Effect, Layer } from "effect"
import type { Signature } from "effect/crypto"
import { Settings } from "./Settings.ts"

// The worker's own keypair. The public key is the node's identity, so keeping
// the node secret keeps the node's history across restarts. Where the secret
// comes from, and how it is saved, is up to `Settings`.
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
      const { nodeId, privateKey } = yield* Settings
      yield* Effect.logInfo(`node id ${nodeId}`)
      return Identity.of({ nodeId, privateKey })
    })
  )
}
