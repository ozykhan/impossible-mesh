import { homedir } from "node:os"
import { isatty } from "node:tty"
import { type NodeId, Signing } from "@impossible-mesh/protocol"
import {
  Config,
  Console,
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Result,
  Runtime
} from "effect"
import { Prompt } from "effect/cli"
import { Signature } from "effect/crypto"
import { Base64Url } from "effect/encoding"

// The person pressed Ctrl+C or Esc at a prompt. The worker stops there,
// without a stack trace.
export class SetupCancelled extends Data.TaggedError("SetupCancelled") {
  override readonly [Runtime.errorReported] = false
}

// Used when nothing else names a coordinator: no saved address, no
// COORDINATOR_URL and nobody at a terminal to ask.
const defaultAddress = new URL("http://localhost:8787")

// Read an address with or without its scheme. A bare host is taken to be
// https, except this machine's own, which is taken to be http.
export const parseAddress = (text: string): Option.Option<URL> => {
  const trimmed = text.trim()
  if (trimmed === "") {
    return Option.none()
  }
  const local = /^(localhost|127\.|\[::1\])/i.test(trimmed)
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `${local ? "http" : "https"}://${trimmed}`)
  return url !== null && (url.protocol === "https:" || url.protocol === "http:") ? Option.some(url) : Option.none()
}

// An address as a person would type it: no trailing slash on a bare host.
export const showAddress = (url: URL): string =>
  url.pathname === "/" && url.search === "" && url.hash === "" ? url.origin : url.href

// The node secret is the node's 32-byte Ed25519 seed, base64url encoded. It is
// exactly what the key file holds.
const decodeSecret = (text: string): Option.Option<Uint8Array> => {
  const bytes = Base64Url.decode(text.trim())
  return Result.isSuccess(bytes) && bytes.success.length === 32 ? Option.some(bytes.success) : Option.none()
}

const shortId = (nodeId: NodeId) => `${nodeId.slice(0, 8)}…`

// What the worker remembers between starts, kept in one folder
// (`~/.impossible-mesh` unless `WORKER_KEY_FILE` points elsewhere): the node
// secret in `worker-key` and the coordinator's address in `coordinator-url`
// beside it.
//
// At a terminal the worker asks for both on every start, with the saved
// values as the answers Enter gives. Anywhere else, such as a script, a
// service or a test, it asks nothing and uses what is saved, so it never waits
// for an answer nobody will type. `COORDINATOR_URL` always wins over the saved
// address and skips its question.
export const loadSettings = Effect.fn("loadSettings")(
  function* (options: { readonly interactive: boolean }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const signature = yield* Signature.Signature

    const keyFile = yield* Config.String("WORKER_KEY_FILE").pipe(
      Config.withDefault(path.join(homedir(), ".impossible-mesh", "worker-key"))
    )
    const addressFile = path.join(path.dirname(keyFile), "coordinator-url")
    const addressFromEnv = yield* Config.option(Config.URL("COORDINATOR_URL"))

    // Ctrl+C leaves the cursor on the prompt's line, so end that line first.
    const ask = <A>(prompt: Prompt.Prompt<A>) =>
      prompt.pipe(Effect.catchTag("QuitError", () => Console.error("").pipe(Effect.andThen(new SetupCancelled()))))

    const writePrivate = Effect.fnUntraced(function* (file: string, text: string) {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* fs.writeFileString(file, text, { mode: 0o600 })
    })

    const nodeIdOf = (privateKey: Signature.PrivateKey<Signature.Ed25519>) =>
      Effect.flatMap(signature.publicKeyOf(privateKey), Signing.nodeIdOf)

    // 1. The coordinator's address.
    const savedAddress = (yield* fs.exists(addressFile))
      ? parseAddress(yield* fs.readFileString(addressFile))
      : Option.none<URL>()

    const askAddress = Effect.gen(function* () {
      const answer = yield* ask(
        Prompt.String({
          message: "Coordinator address",
          default: Option.match(savedAddress, { onNone: () => "", onSome: showAddress }),
          validate: (text) =>
            Option.match(parseAddress(text), {
              onNone: () => Effect.fail("Type the coordinator's address, such as https://coordinator.example.com"),
              onSome: (url) => Effect.succeed(showAddress(url))
            })
        })
      )
      const url = Option.getOrElse(parseAddress(answer), () => defaultAddress)
      if (Option.match(savedAddress, { onNone: () => true, onSome: (saved) => saved.href !== url.href })) {
        yield* writePrivate(addressFile, `${showAddress(url)}\n`)
        yield* Effect.logInfo(`saved the coordinator's address in ${addressFile}`)
      }
      return url
    })

    const coordinatorUrl = Option.isSome(addressFromEnv)
      ? addressFromEnv.value
      : options.interactive
        ? yield* askAddress
        : Option.getOrElse(savedAddress, () => defaultAddress)

    // 2. The node secret. The node's id is its public key, so keeping the
    // secret keeps the node's history and earnings across restarts. Nobody
    // issues it: the worker makes one the first time it starts.
    const savedSecret = (yield* fs.exists(keyFile))
      ? Option.some((yield* fs.readFileString(keyFile)).trim())
      : Option.none<string>()

    const load = Effect.fnUntraced(function* (secret: string) {
      const seed = decodeSecret(secret)
      if (Option.isNone(seed)) {
        return yield* Effect.die(new Error(`${keyFile} is not a valid node secret`))
      }
      return yield* Signature.privateKey(Signature.ed25519, seed.value)
    })

    const create = Effect.gen(function* () {
      const { privateKey } = yield* signature.generateKeyPair(Signature.ed25519)
      yield* writePrivate(keyFile, `${Base64Url.encode(yield* Signature.toBytes(privateKey))}\n`)
      yield* Effect.logInfo(`made a new node secret and saved it in ${keyFile}`)
      return privateKey
    })

    const loadOrCreate = Option.match(savedSecret, { onNone: () => create, onSome: load })

    // A secret typed at the prompt replaces the saved one. The old one is kept
    // beside it, named after its node, so its earnings are not lost by mistake.
    const replace = Effect.fnUntraced(function* (secret: string) {
      const privateKey = yield* load(secret)
      if (Option.isSome(savedSecret)) {
        const old = yield* load(savedSecret.value)
        const backup = `${keyFile}.${(yield* nodeIdOf(old)).slice(0, 8)}.old`
        yield* writePrivate(backup, `${savedSecret.value}\n`)
        yield* Effect.logInfo(`kept the node secret it replaced in ${backup}`)
      }
      yield* writePrivate(keyFile, `${secret}\n`)
      yield* Effect.logInfo(`saved the node secret in ${keyFile}`)
      return privateKey
    })

    const askSecret = Effect.gen(function* () {
      const current = Option.isSome(savedSecret)
        ? Option.some(yield* nodeIdOf(yield* load(savedSecret.value)))
        : Option.none<NodeId>()
      const answer = Redacted.value(
        yield* ask(
          Prompt.Password({
            message: Option.match(current, {
              onNone: () => "Node secret (Enter makes a new one)",
              onSome: (nodeId) => `Node secret (Enter keeps node ${shortId(nodeId)})`
            }),
            validate: (text) =>
              text.trim() === "" || Option.isSome(decodeSecret(text))
                ? Effect.succeed(text.trim())
                : Effect.fail("A node secret is the 43 characters in a worker-key file. Ctrl+U clears what you typed.")
          })
        )
      )
      if (answer === "") {
        return yield* loadOrCreate
      }
      const secret = Base64Url.encode(Option.getOrThrow(decodeSecret(answer)))
      return Option.contains(savedSecret, secret) ? yield* load(secret) : yield* replace(secret)
    })

    const privateKey = options.interactive ? yield* askSecret : yield* loadOrCreate
    const nodeId = yield* nodeIdOf(privateKey)

    return { coordinatorUrl, nodeId, privateKey }
  },
  Effect.catchIf((error) => error._tag !== "SetupCancelled", Effect.die)
)

export class Settings extends Context.Service<Settings, Effect.Success<ReturnType<typeof loadSettings>>>()(
  "@impossible-mesh/worker/Settings"
) {
  // Asks only when both stdin and stdout are a terminal. `isatty` checks the
  // file descriptors without touching `process.stdin`, which can switch an
  // inherited pipe to non-blocking.
  static readonly layer = Layer.effect(
    Settings,
    Effect.suspend(() => loadSettings({ interactive: isatty(0) && isatty(1) }))
  )
}
