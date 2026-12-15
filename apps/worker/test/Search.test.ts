import { expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { ConfigProvider, Effect, Layer } from "effect"
import { Digest } from "effect/crypto"
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http"
import { decodeEntities, duckDuckGo, readDuckDuckGoPage, tidyResults, unwrapDuckDuckGoLink } from "../src/Search.ts"
import { Tasks } from "../src/Tasks.ts"

const resultsPage = await Bun.file(new URL("./fixtures/duckduckgo-results.html", import.meta.url)).text()

const noResultsPage = `<html><body><div id="links" class="results">
  <div class="result results_links results_links_deep result--no-result"><div class="no-results">No results.</div></div>
</div></body></html>`

const botCheckPage = `<html><body><form id="challenge-form" action="/anomaly.js" method="post">
  <div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>
</form></body></html>`

// An HTTP client that answers every request with `respond`, and keeps the
// requests it was sent.
const fakeHttp = (respond: (request: HttpClientRequest.HttpClientRequest) => Response) => {
  const sent: Array<{ readonly request: HttpClientRequest.HttpClientRequest; readonly url: URL }> = []
  const client = HttpClient.make((request, url) => {
    sent.push({ request, url })
    return Effect.succeed(HttpClientResponse.fromWeb(request, respond(request)))
  })
  return { client, sent }
}

const formOf = (request: HttpClientRequest.HttpClientRequest) =>
  request.body._tag === "Uint8Array" ? new URLSearchParams(new TextDecoder().decode(request.body.body)) : undefined

test("entities are decoded, and unknown ones left alone", () => {
  expect(decodeEntities("a &amp; b &lt;c&gt; &quot;d&quot; &#x27;e&#39; &mdash; &bogus; &constructor;")).toBe(
    `a & b <c> "d" 'e' — &bogus; &constructor;`
  )
})

test("DuckDuckGo's own links are unwrapped and its ads dropped", () => {
  expect(unwrapDuckDuckGoLink("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1&rut=x")).toBe(
    "https://example.com/a?b=1"
  )
  expect(unwrapDuckDuckGoLink("https://duckduckgo.com/y.js?ad_domain=shop.example")).toBeUndefined()
  expect(unwrapDuckDuckGoLink("https://duckduckgo.com/privacy")).toBe("https://duckduckgo.com/privacy")
  expect(unwrapDuckDuckGoLink("https://example.com/page")).toBe("https://example.com/page")
})

test("a results page is read in order, without ads, duplicates or markup", () => {
  const page = readDuckDuckGoPage(resultsPage)
  expect(page._tag).toBe("Results")
  if (page._tag !== "Results") return
  expect(tidyResults(page.results, 10)).toEqual([
    {
      title: "Lighthouse - Wikipedia",
      url: "https://en.wikipedia.org/wiki/Lighthouse",
      snippet:
        "A lighthouse is a tower, building, or other type of physical structure designed to emit light from a system of lamps & lenses and to serve as a beacon for navigational aid."
    },
    {
      title: "Lighthouses (U.S. National Park Service)",
      url: "https://www.nps.gov/subjects/lighthouses/index.htm",
      snippet: "America's lighthouses — their keepers, lenses and history."
    },
    {
      title: `"The Keepers": life on the rock`,
      url: "https://example.org/keepers?a=1&b=2",
      snippet: "Stories from keepers of remote lights."
    }
  ])
  expect(tidyResults(page.results, 2).map((result) => result.url)).toEqual([
    "https://en.wikipedia.org/wiki/Lighthouse",
    "https://www.nps.gov/subjects/lighthouses/index.htm"
  ])
})

test("a page that says nothing matched has no results, and a bot check or a strange page is a failure", () => {
  expect(readDuckDuckGoPage(noResultsPage)).toEqual({ _tag: "Results", results: [] })
  expect(readDuckDuckGoPage(botCheckPage)).toEqual({ _tag: "Blocked" })
  expect(readDuckDuckGoPage("<html><body><p>Something new</p></body></html>")).toEqual({ _tag: "Unreadable" })
})

test("long text is cut to what the protocol allows, and links that are not web pages are dropped", () => {
  const results = tidyResults(
    [
      { title: "x".repeat(600), url: "https://example.com/long", snippet: "y".repeat(1_200) },
      { title: "Script", url: "javascript:alert(1)", snippet: "" },
      { title: "Not a link", url: "", snippet: "" }
    ],
    10
  )
  expect(results).toHaveLength(1)
  expect(results[0]?.title).toHaveLength(500)
  expect(results[0]?.title.endsWith("…")).toBe(true)
  expect(results[0]?.snippet).toHaveLength(1_000)
})

test("DuckDuckGo is asked with a form, and a refusal is a failure", async () => {
  const ok = fakeHttp(() => new Response(resultsPage, { status: 200 }))
  const results = await Effect.runPromise(duckDuckGo(ok.client, "test-agent").search("lighthouse", 2))
  expect(results).toHaveLength(2)
  const [{ request, url }] = ok.sent as [(typeof ok.sent)[number]]
  expect(request.method).toBe("POST")
  expect(url.href).toBe("https://html.duckduckgo.com/html/")
  expect(request.headers["user-agent"]).toBe("test-agent")
  expect(formOf(request)?.get("q")).toBe("lighthouse")
  expect(formOf(request)?.get("kl")).toBe("us-en")

  const refused = fakeHttp(() => new Response("", { status: 202 }))
  const error = await Effect.runPromise(Effect.flip(duckDuckGo(refused.client, "test-agent").search("lighthouse", 2)))
  expect(error._tag).toBe("SearchFailed")
  expect(error.message).toContain("refused this machine")

  const challenged = fakeHttp(() => new Response(botCheckPage, { status: 200 }))
  const challenge = await Effect.runPromise(
    Effect.flip(duckDuckGo(challenged.client, "test-agent").search("lighthouse", 2))
  )
  expect(challenge.message).toContain("prove it is not a bot")
})

// The worker's tasks with images off and DuckDuckGo answered by `respond`.
const tasksWith = (respond: (request: HttpClientRequest.HttpClientRequest) => Response) => {
  const http = fakeHttp(respond)
  const layer = Tasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        BunServices.layer,
        Digest.layerWebCrypto,
        Layer.succeed(HttpClient.HttpClient, http.client),
        ConfigProvider.layer(ConfigProvider.fromUnknown({ WORKER_IMAGES: "off", WORKER_DEVICE: "Test Machine" }))
      )
    )
  )
  return { layer, sent: http.sent }
}

test("a worker offers search, runs it, and stops offering it for a while when DuckDuckGo refuses", async () => {
  let status = 200
  const { layer, sent } = tasksWith(() => new Response(resultsPage, { status }))
  await Effect.runPromise(
    Effect.gen(function* () {
      const tasks = yield* Tasks
      expect(yield* tasks.capabilities).toMatchObject({
        tasks: ["echo", "search"],
        models: [{ task: "search", name: "duckduckgo" }],
        device: "Test Machine"
      })

      const { output } = yield* tasks.run({ task: "search", query: "lighthouse", limit: 3 })
      expect(output.task).toBe("search")
      if (output.task !== "search") return
      expect(output.engine).toBe("duckduckgo")
      expect(output.results).toHaveLength(3)

      // A job for an engine this worker does not run fails without asking.
      const other = yield* Effect.flip(tasks.run({ task: "search", query: "lighthouse", engine: "elsewhere" }))
      expect(other.message).toBe("This worker searches with duckduckgo, not elsewhere")
      expect(sent).toHaveLength(1)
    }).pipe(Effect.provide(layer))
  )

  // A refusal fails the job and takes search off the list. A fresh layer
  // starts a fresh worker, so the test does not wait out the spacing between
  // queries.
  status = 429
  await Effect.runPromise(
    Effect.gen(function* () {
      const tasks = yield* Tasks
      const failed = yield* Effect.flip(tasks.run({ task: "search", query: "lighthouse" }))
      expect(failed._tag).toBe("ModelFailed")
      expect(yield* tasks.capabilities).toMatchObject({ tasks: ["echo"], models: [], device: "Test Machine" })
      const resting = yield* Effect.flip(tasks.run({ task: "search", query: "lighthouse" }))
      expect(resting.message).toBe("This worker is not searching right now")
    }).pipe(Effect.provide(layer))
  )
})
