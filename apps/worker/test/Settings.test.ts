import { expect, test } from "bun:test"
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunFileSystem, BunPath } from "@effect/platform-bun"
import { type Cause, ConfigProvider, Effect, Exit, Layer, Option, Queue, Terminal } from "effect"
import { SecureRandom, Signature } from "effect/crypto"
import { loadSettings, parseAddress, showAddress } from "../src/Settings.ts"

// Pressing Enter on what the prompt already shows.
const Enter = { enter: true } as const
// Pressing Ctrl+C.
const CtrlC = { quit: true } as const
type Answer = string | typeof Enter | typeof CtrlC

// A terminal that gives the worker these answers, in order, as keys. A string
// clears what the prompt filled in, types the string and presses Enter. A
// question asked again after a refused answer takes the next answer.
const fakeTerminal = (answers: ReadonlyArray<Answer>) => {
  const shown: Array<string> = []
  const key = (name: string, options: { readonly input?: string; readonly ctrl?: boolean } = {}) => ({
    input: Option.fromUndefinedOr(options.input),
    key: { name, ctrl: options.ctrl ?? false, meta: false, shift: false }
  })
  const keys = answers.flatMap((answer): Array<Terminal.UserInput> => {
    if (typeof answer === "string") {
      return [key("u", { ctrl: true }), ...[...answer].map((char) => key(char, { input: char })), key("return")]
    }
    return answer === Enter ? [key("return")] : [key("c", { ctrl: true })]
  })
  // Every question reads from the same keys, so whatever one leaves is there
  // for the next.
  const queue = Effect.runSync(Queue.make<Terminal.UserInput, Cause.Done>())
  Queue.offerAllUnsafe(queue, keys)
  if (answers.at(-1) === CtrlC) {
    Queue.endUnsafe(queue)
  }
  const terminal = Terminal.make({
    columns: Effect.succeed(120),
    rows: Effect.succeed(40),
    size: Queue.make<Terminal.Size, Cause.Done>(),
    readLine: Effect.never,
    display: (text) => Effect.sync(() => void shown.push(text)),
    readInput: Effect.succeed(queue)
  })
  return {
    layer: Layer.succeed(Terminal.Terminal, terminal),
    shown: () => shown.join(""),
    keysLeft: () => Queue.sizeUnsafe(queue)
  }
}

const run = (
  folder: string,
  options: {
    readonly interactive: boolean
    readonly terminal?: Layer.Layer<Terminal.Terminal>
    readonly env?: Record<string, string>
  }
) =>
  Effect.runPromiseExit(
    loadSettings({ interactive: options.interactive }).pipe(
      Effect.provide(
        Layer.mergeAll(
          BunFileSystem.layer,
          BunPath.layer,
          Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          options.terminal ?? fakeTerminal([]).layer,
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ WORKER_KEY_FILE: join(folder, "worker-key"), ...options.env })
          )
        )
      )
    )
  )

const settingsOf = async (exit: Awaited<ReturnType<typeof run>>) => {
  if (Exit.isFailure(exit)) {
    throw new Error(`loading the settings failed: ${String(exit.cause)}`)
  }
  return exit.value
}

const newFolder = () => mkdtemp(join(tmpdir(), "impossible-mesh-settings-"))
const read = (folder: string, file: string) => readFile(join(folder, file), "utf8")

// A secret for a second node, as a worker-key file holds it.
const otherSecret = async () => {
  const folder = await newFolder()
  const settings = await settingsOf(await run(folder, { interactive: false }))
  return { secret: (await read(folder, "worker-key")).trim(), nodeId: settings.nodeId }
}

test("an address can be typed without its scheme", () => {
  const shown = (text: string) => Option.map(parseAddress(text), showAddress)
  expect(shown("coordinator.example.com")).toEqual(Option.some("https://coordinator.example.com"))
  expect(shown(" https://coordinator.example.com/ ")).toEqual(Option.some("https://coordinator.example.com"))
  expect(shown("localhost:8787")).toEqual(Option.some("http://localhost:8787"))
  expect(shown("127.0.0.1:8787")).toEqual(Option.some("http://127.0.0.1:8787"))
  expect(shown("http://10.0.0.5:8787/mesh")).toEqual(Option.some("http://10.0.0.5:8787/mesh"))
  expect(shown("")).toEqual(Option.none())
  expect(shown("ftp://coordinator.example.com")).toEqual(Option.none())
  expect(shown("https://")).toEqual(Option.none())
})

test("away from a terminal it asks nothing, makes a secret and uses the default address", async () => {
  const folder = await newFolder()
  const settings = await settingsOf(await run(folder, { interactive: false }))
  expect(settings.coordinatorUrl.href).toBe("http://localhost:8787/")
  expect(await readdir(folder)).toEqual(["worker-key"])

  // The next start is the same node.
  const again = await settingsOf(await run(folder, { interactive: false }))
  expect(again.nodeId).toBe(settings.nodeId)
})

test("away from a terminal it uses the saved address", async () => {
  const folder = await newFolder()
  await writeFile(join(folder, "coordinator-url"), "https://coordinator.example.com\n")
  const settings = await settingsOf(await run(folder, { interactive: false }))
  expect(settings.coordinatorUrl.href).toBe("https://coordinator.example.com/")
})

test("the first start at a terminal asks for the address and saves it beside the secret", async () => {
  const folder = await newFolder()
  const terminal = fakeTerminal(["", "coordinator.example.com", Enter])
  const settings = await settingsOf(await run(folder, { interactive: true, terminal: terminal.layer }))
  expect(terminal.keysLeft()).toBe(0)
  // An empty address is refused and asked again.
  expect(terminal.shown()).toContain("Type the coordinator's address")
  expect(terminal.shown()).toContain("Node secret (Enter makes a new one)")
  expect(settings.coordinatorUrl.href).toBe("https://coordinator.example.com/")
  expect(await read(folder, "coordinator-url")).toBe("https://coordinator.example.com\n")
  expect((await readdir(folder)).sort()).toEqual(["coordinator-url", "worker-key"])
})

test("pressing Enter keeps the saved address and secret", async () => {
  const folder = await newFolder()
  await writeFile(join(folder, "coordinator-url"), "https://coordinator.example.com\n")
  const first = await settingsOf(await run(folder, { interactive: false }))
  const secret = await read(folder, "worker-key")

  const terminal = fakeTerminal([Enter, Enter])
  const settings = await settingsOf(await run(folder, { interactive: true, terminal: terminal.layer }))
  expect(terminal.keysLeft()).toBe(0)
  expect(terminal.shown()).toContain(`Enter keeps node ${first.nodeId.slice(0, 8)}`)
  // The secret is never shown.
  expect(terminal.shown()).not.toContain(secret.trim())
  expect(settings.coordinatorUrl.href).toBe("https://coordinator.example.com/")
  expect(settings.nodeId).toBe(first.nodeId)
  expect(await read(folder, "worker-key")).toBe(secret)
  expect((await readdir(folder)).sort()).toEqual(["coordinator-url", "worker-key"])
})

test("a typed address replaces the saved one", async () => {
  const folder = await newFolder()
  await writeFile(join(folder, "coordinator-url"), "https://old.example.com\n")
  const terminal = fakeTerminal(["https://new.example.com", Enter])
  const settings = await settingsOf(await run(folder, { interactive: true, terminal: terminal.layer }))
  expect(settings.coordinatorUrl.href).toBe("https://new.example.com/")
  expect(await read(folder, "coordinator-url")).toBe("https://new.example.com\n")
})

test("a typed secret becomes this node, and the one it replaces is kept", async () => {
  const folder = await newFolder()
  const first = await settingsOf(await run(folder, { interactive: false }))
  const firstSecret = await read(folder, "worker-key")
  const other = await otherSecret()

  const terminal = fakeTerminal(["localhost:8787", "not a secret", other.secret])
  const settings = await settingsOf(await run(folder, { interactive: true, terminal: terminal.layer }))
  expect(terminal.shown()).toContain("A node secret is the 43 characters")
  expect(settings.nodeId).toBe(other.nodeId)
  expect(await read(folder, "worker-key")).toBe(`${other.secret}\n`)
  expect(await read(folder, `worker-key.${first.nodeId.slice(0, 8)}.old`)).toBe(firstSecret)

  // Typing the secret that is already saved changes nothing.
  const again = fakeTerminal(["localhost:8787", other.secret])
  expect((await settingsOf(await run(folder, { interactive: true, terminal: again.layer }))).nodeId).toBe(other.nodeId)
  expect((await readdir(folder)).length).toBe(3)
})

test("COORDINATOR_URL wins over the saved address and skips its question", async () => {
  const folder = await newFolder()
  await writeFile(join(folder, "coordinator-url"), "https://saved.example.com\n")
  const terminal = fakeTerminal([Enter])
  const settings = await settingsOf(
    await run(folder, {
      interactive: true,
      terminal: terminal.layer,
      env: { COORDINATOR_URL: "http://localhost:9999" }
    })
  )
  expect(terminal.keysLeft()).toBe(0)
  expect(terminal.shown()).not.toContain("Coordinator address")
  expect(settings.coordinatorUrl.href).toBe("http://localhost:9999/")
  expect(await read(folder, "coordinator-url")).toBe("https://saved.example.com\n")
})

test("Ctrl+C at a question stops the worker without saving anything", async () => {
  const folder = await newFolder()
  const terminal = fakeTerminal([CtrlC])
  const exit = await run(folder, { interactive: true, terminal: terminal.layer })
  expect(Exit.isFailure(exit) && String(exit.cause)).toContain("SetupCancelled")
  expect(await readdir(folder)).toEqual([])
})
