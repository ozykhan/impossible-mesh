import { afterAll, beforeEach, expect, test } from "bun:test"
import {
  type Assignment,
  type SearchOutput,
  SearchOutput as SearchOutputSchema,
  Signing
} from "@impossible-mesh/protocol"
import { Effect, Schema } from "effect"
import { clientFor, makeHarness, makeNode, reset, signUp } from "./support.ts"

const { run, dispose } = makeHarness()
beforeEach(() => run(reset))
afterAll(dispose)

const search = (query: string, extra: { readonly limit?: number; readonly engine?: string } = {}) =>
  ({ task: "search", query, ...extra }) as const

const searchNode = (...engines: ReadonlyArray<string>) =>
  makeNode({
    tasks: ["search"],
    models: (engines.length === 0 ? ["duckduckgo"] : engines).map((name) => ({ task: "search", name })),
    device: "Test Machine, 8 GB"
  })

const found = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    title: `Page ${index + 1}`,
    url: `https://example.com/${index + 1}`,
    snippet: `What page ${index + 1} says.`
  }))

const answer = (results: SearchOutput["results"], engine = "duckduckgo"): SearchOutput => ({
  task: "search",
  engine,
  results,
  ms: 321
})

// Hand in a signed search result for the assignment.
const handIn = Effect.fnUntraced(function* (
  node: Effect.Success<ReturnType<typeof makeNode>>,
  assignment: Assignment,
  output: SearchOutput
) {
  const client = yield* clientFor("")
  return yield* client.workers.result({
    payload: {
      jobId: assignment.jobId,
      leaseToken: assignment.leaseToken,
      output,
      signature: yield* node.signResult(assignment.jobId, output)
    }
  })
})

test("a search job holds its price and gets a limit before it is queued", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const job = yield* client.jobs.submit({ payload: { input: search("lighthouses of brittany") } })
      expect(job.status).toBe("queued")
      expect(job.price).toBe(20)
      expect(job.input).toEqual(search("lighthouses of brittany", { limit: 10 }))
      expect((yield* client.accounts.balance()).balance).toBe(80)

      // A limit the client chose is kept.
      const chosen = yield* client.jobs.submit({ payload: { input: search("fog horns", { limit: 3 }) } })
      expect(chosen.input).toEqual(search("fog horns", { limit: 3 }))
    })
  ))

test("a search job goes from queued to done, and the node is paid for it", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* searchNode()
      const job = yield* client.jobs.submit({ payload: { input: search("tallest lighthouse") } })

      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")
      expect(assignment.input).toEqual(job.input)

      const output = answer(found(3))
      const { earned } = yield* handIn(node, assignment, output)
      expect(earned).toBe(18)

      const done = yield* client.jobs.get({ params: { id: job.id } })
      expect(done.status).toBe("done")
      expect(done.output).toEqual(output)
      expect(done.receipt?.charged).toBe(20)
      expect(done.receipt?.paidToNode).toBe(18)
      expect(done.receipt?.fee).toBe(2)
      expect(done.receipt?.device).toBe("Test Machine, 8 GB")
      if (!done.receipt) return
      // The node's signature covers the results.
      const message = Signing.resultMessage(done.id, done.receipt.outputHash)
      expect(yield* Signing.verify(done.receipt.nodeId, done.receipt.signature, message)).toBe(true)
    })
  ))

test("no results is a fair answer", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* searchNode()
      const job = yield* client.jobs.submit({ payload: { input: search("qzxqzxqzx lighthouse qzxqzx") } })
      const assignment = yield* node.poll()
      if (!assignment) throw new Error("no assignment")
      yield* handIn(node, assignment, answer([]))
      expect((yield* client.jobs.get({ params: { id: job.id } })).status).toBe("done")
    })
  ))

test("a search job goes only to nodes that search, and one that names an engine only to nodes with it", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const echoOnly = yield* makeNode({ tasks: ["echo"] })
      // An image model that happens to share the engine's name does not count.
      const imageOnly = yield* makeNode({
        tasks: ["image", "search"],
        models: [{ task: "image", name: "brave", sizes: [{ width: 256, height: 256 }] }]
      })
      const duckDuckGo = yield* searchNode("duckduckgo")
      const brave = yield* searchNode("brave", "duckduckgo")

      const job = yield* client.jobs.submit({ payload: { input: search("brave new world", { engine: "brave" }) } })
      expect(yield* echoOnly.poll()).toBeNull()
      expect(yield* imageOnly.poll()).toBeNull()
      expect(yield* duckDuckGo.poll()).toBeNull()
      expect((yield* brave.poll())?.jobId).toBe(job.id)

      const any = yield* client.jobs.submit({ payload: { input: search("any engine will do") } })
      expect((yield* duckDuckGo.poll())?.jobId).toBe(any.id)
    })
  ))

test("results that do not answer the job fail it and refund it", () =>
  run(
    Effect.gen(function* () {
      const { client } = yield* signUp
      const node = yield* searchNode("brave", "duckduckgo")
      const cases: ReadonlyArray<{
        readonly input: ReturnType<typeof search>
        readonly output: SearchOutput
        readonly message: string
      }> = [
        {
          input: search("too many", { limit: 2 }),
          output: answer(found(3)),
          message: "There are 3 results, but the job asked for at most 2"
        },
        {
          input: search("wrong engine", { engine: "brave" }),
          output: answer(found(2), "duckduckgo"),
          message: "The results come from duckduckgo, but the job asked for brave"
        },
        {
          input: search("same page twice"),
          output: answer([...found(2), found(1)[0]!]),
          message: "The results list the same page more than once"
        }
      ]
      for (const { input, message, output } of cases) {
        const job = yield* client.jobs.submit({ payload: { input } })
        const assignment = yield* node.poll()
        if (!assignment) throw new Error("no assignment")
        expect(assignment.jobId).toBe(job.id)
        const error = yield* handIn(node, assignment, output).pipe(Effect.flip)
        expect(error._tag).toBe("InvalidOutput")

        const failed = yield* client.jobs.get({ params: { id: job.id } })
        expect(failed.status).toBe("failed")
        expect(failed.error).toEqual({ code: "invalid_output", message })
        expect(failed.refunded).toBe(true)
      }
      expect((yield* client.accounts.balance()).balance).toBe(100)
    })
  ))

test("a search result must link to a web page", () => {
  const decode = Schema.decodeUnknownExit(SearchOutputSchema)
  const withUrl = (url: string) => ({
    task: "search",
    engine: "duckduckgo",
    results: [{ title: "A page", url, snippet: "" }],
    ms: 1
  })
  expect(decode(withUrl("https://example.com/a"))).toHaveProperty("_tag", "Success")
  for (const url of ["javascript:alert(1)", "ftp://example.com/a", "https://exa mple.com", "/relative"]) {
    expect(decode(withUrl(url))).toHaveProperty("_tag", "Failure")
  }
})
