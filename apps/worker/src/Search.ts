import { type SearchResult } from "@impossible-mesh/protocol"
import { Clock, Duration, Effect, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"

// A search engine could not answer: it blocked this machine, timed out, or
// sent a page this worker cannot read.
export class SearchFailed extends Schema.TaggedError<SearchFailed>()("SearchFailed", {
  engine: Schema.String,
  message: Schema.String
}) {}

export interface SearchEngine {
  // The name nodes list and jobs ask for, such as "duckduckgo".
  readonly name: string
  search(query: string, limit: number): Effect.Effect<ReadonlyArray<SearchResult>, SearchFailed>
}

// How long to wait for an engine before giving up on the job.
const requestTimeout = Duration.seconds(15)

// The longest title and snippet a result may carry, as the protocol allows.
const maxTitle = 500
const maxSnippet = 1_000
const maxUrl = 2_048

// The entities that turn up in search results. Numeric ones are decoded too.
const namedEntities = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["hellip", "…"],
  ["mdash", "—"],
  ["ndash", "–"],
  ["lsquo", "‘"],
  ["rsquo", "’"],
  ["ldquo", "“"],
  ["rdquo", "”"],
  ["laquo", "«"],
  ["raquo", "»"],
  ["middot", "·"],
  ["copy", "©"],
  ["reg", "®"],
  ["trade", "™"]
])

export const decodeEntities = (text: string): string =>
  text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, name: string) => {
    if (name.startsWith("#")) {
      const code =
        name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    return namedEntities.get(name.toLowerCase()) ?? match
  })

// Plain text from a piece of HTML: tags dropped, entities decoded, runs of
// white space made one space.
const plainText = (html: string): string =>
  decodeEntities(html.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim()

const truncate = (text: string, max: number): string => {
  if (text.length <= max) {
    return text
  }
  let cut = text.slice(0, max - 1)
  // Do not leave half of a character that takes two UTF-16 units.
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) {
    cut = cut.slice(0, -1)
  }
  return `${cut.trimEnd()}…`
}

interface Found {
  readonly title: string
  readonly url: string
  readonly snippet: string
}

// The results as the protocol accepts them: web links only, each page once,
// text cut to length, and no more than were asked for.
export const tidyResults = (found: ReadonlyArray<Found>, limit: number): ReadonlyArray<SearchResult> => {
  const seen = new Set<string>()
  const results: Array<SearchResult> = []
  for (const item of found) {
    if (results.length >= limit) {
      break
    }
    let url: URL
    try {
      url = new URL(item.url)
    } catch {
      continue
    }
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.href.length > maxUrl || seen.has(url.href)) {
      continue
    }
    seen.add(url.href)
    results.push({
      title: truncate(plainText(item.title), maxTitle),
      url: url.href,
      snippet: truncate(plainText(item.snippet), maxSnippet)
    })
  }
  return results
}

// DuckDuckGo's page without scripts. https://html.duckduckgo.com/html/
const duckDuckGoUrl = "https://html.duckduckgo.com/html/"

// DuckDuckGo answers a machine it takes for a bot with a challenge page
// instead of results.
const duckDuckGoBlockMarkers = [
  "anomaly-modal",
  "anomaly_modal",
  "/anomaly.js",
  "bots use duckduckgo",
  'id="challenge-form"'
]

// DuckDuckGo blocks quickly asked queries, so one worker leaves this long
// between them.
const duckDuckGoSpacing = Duration.seconds(2)

// Where a result on DuckDuckGo's page really points. Its links can go through
// its own redirect, /l/?uddg=<the page>, and its ads through /y.js.
export const unwrapDuckDuckGoLink = (href: string): string | undefined => {
  let url: URL
  try {
    url = new URL(href, "https://duckduckgo.com")
  } catch {
    return undefined
  }
  if (url.hostname === "duckduckgo.com" || url.hostname.endsWith(".duckduckgo.com")) {
    if (url.pathname === "/l/") {
      return url.searchParams.get("uddg") ?? undefined
    }
    if (url.pathname === "/y.js") {
      return undefined
    }
  }
  return url.href
}

// What DuckDuckGo's page says: its results in order, or why it has none.
export type DuckDuckGoPage =
  | { readonly _tag: "Results"; readonly results: ReadonlyArray<Found> }
  | { readonly _tag: "Blocked" }
  | { readonly _tag: "Unreadable" }

export const readDuckDuckGoPage = (html: string): DuckDuckGoPage => {
  const lower = html.toLowerCase()
  if (duckDuckGoBlockMarkers.some((marker) => lower.includes(marker))) {
    return { _tag: "Blocked" }
  }

  // Each result is a div.result, with its link and title in a.result__a and
  // the text under it in .result__snippet. Ads carry result--ad.
  const found: Array<{ title: string; url: string; snippet: string; ad: boolean }> = []
  let current: (typeof found)[number] | undefined
  let noResults = false
  new HTMLRewriter()
    .on("div.result", {
      element(element) {
        const classes = (element.getAttribute("class") ?? "").split(/\s+/)
        current = { title: "", url: "", snippet: "", ad: classes.includes("result--ad") }
        found.push(current)
      }
    })
    .on("div.result a.result__a", {
      element(element) {
        if (current !== undefined) {
          current.url = unwrapDuckDuckGoLink(decodeEntities(element.getAttribute("href") ?? "")) ?? ""
        }
      },
      text(chunk) {
        if (current !== undefined) {
          current.title += chunk.text
        }
      }
    })
    .on("div.result .result__snippet", {
      text(chunk) {
        if (current !== undefined) {
          current.snippet += chunk.text
        }
      }
    })
    .on(".no-results", {
      element() {
        noResults = true
      }
    })
    .transform(html)

  const results = found.filter((result) => !result.ad && result.url !== "")
  if (results.length > 0) {
    return { _tag: "Results", results }
  }
  // An empty page is fine when DuckDuckGo says nothing matched. Otherwise the
  // page has changed and this worker no longer knows where the results are.
  if (noResults || lower.includes("no results") || lower.includes("not find any results")) {
    return { _tag: "Results", results: [] }
  }
  return { _tag: "Unreadable" }
}

// Searches DuckDuckGo's page without scripts. Needs no key.
export const duckDuckGo = (http: HttpClient.HttpClient, userAgent: string): SearchEngine => {
  const name = "duckduckgo"
  const failed = (message: string) => new SearchFailed({ engine: name, message })
  let lastAskedAt = 0

  const search = Effect.fn("DuckDuckGo.search")(function* (query: string, limit: number) {
    const wait = lastAskedAt + Duration.toMillis(duckDuckGoSpacing) - (yield* Clock.currentTimeMillis)
    if (wait > 0) {
      yield* Effect.sleep(Duration.millis(wait))
    }
    lastAskedAt = yield* Clock.currentTimeMillis

    const response = yield* HttpClientRequest.post(duckDuckGoUrl).pipe(
      // kl=us-en asks for the same region from every node, so two nodes
      // running one query find much the same pages.
      HttpClientRequest.bodyUrlParams({ q: query, kl: "us-en" }),
      HttpClientRequest.setHeaders({ "user-agent": userAgent, accept: "text/html" }),
      http.execute
    )
    if (response.status === 202 || response.status === 403 || response.status === 429) {
      return yield* failed(`DuckDuckGo refused this machine (status ${response.status}), probably as a bot`)
    }
    if (response.status !== 200) {
      return yield* failed(`DuckDuckGo answered with status ${response.status}`)
    }
    const page = readDuckDuckGoPage(yield* response.text)
    switch (page._tag) {
      case "Blocked":
        return yield* failed("DuckDuckGo asked this machine to prove it is not a bot")
      case "Unreadable":
        return yield* failed("DuckDuckGo's page has no results where this worker looks for them")
      case "Results":
        return tidyResults(page.results, limit)
    }
  })

  return {
    name,
    search: (query, limit) =>
      search(query, limit).pipe(
        Effect.timeoutOrElse({
          duration: requestTimeout,
          orElse: () => Effect.fail(failed("DuckDuckGo did not answer in time"))
        }),
        Effect.catchTag("HttpClientError", (error) =>
          Effect.fail(failed(`Could not reach DuckDuckGo: ${error.message}`))
        )
      )
  }
}
