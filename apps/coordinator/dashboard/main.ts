// The status dashboard. It reads GET /status every few seconds and draws it.
//
// Everything in the report that a worker or a client wrote, such as a node's
// device name or a check's detail, goes into the page as text, never as HTML.
import type { JobErrorCode, JobPurpose, MeshStatus, NodeStanding, TaskKind } from "@impossible-mesh/protocol"
import type { DateTime } from "effect"

// The report as it arrives: times are ISO strings.
type Wire<T> = T extends string | number | boolean | null
  ? T
  : T extends DateTime.Utc
    ? string
    : T extends ReadonlyArray<infer A>
      ? ReadonlyArray<Wire<A>>
      : T extends object
        ? { readonly [K in keyof T]: Wire<T[K]> }
        : T
type Report = Wire<MeshStatus>
type MeshNode = Report["nodes"][number]
type Job = Report["jobs"]["recent"][number]
type Check = Report["checks"]["recent"][number]
type Hour = Report["jobs"]["hourly"][number]

const refreshEvery = 5_000
const tasks: ReadonlyArray<TaskKind> = ["echo", "image", "search", "train"]

// ---------------------------------------------------------------------------
// Building the page

type Child = Node | string | number | null | undefined | false

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Readonly<Record<string, string>> | null,
  ...children: ReadonlyArray<Child>
): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tag)
  for (const [name, value] of Object.entries(attrs ?? {})) {
    element.setAttribute(name, value)
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    element.append(typeof child === "object" ? child : String(child))
  }
  return element
}

const svgNs = "http://www.w3.org/2000/svg"
const svg = <K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Readonly<Record<string, string | number>>,
  ...children: ReadonlyArray<SVGElement | string>
): SVGElementTagNameMap[K] => {
  const element = document.createElementNS(svgNs, tag)
  for (const [name, value] of Object.entries(attrs)) {
    element.setAttribute(name, String(value))
  }
  element.append(...children)
  return element
}

const byId = (id: string): HTMLElement => {
  const element = document.getElementById(id)
  if (element === null) throw new Error(`The page has no #${id}`)
  return element
}

const table = (head: ReadonlyArray<string | readonly [string, "num"]>, rows: ReadonlyArray<HTMLTableRowElement>) =>
  el(
    "div",
    { class: "scroll" },
    el(
      "table",
      null,
      el(
        "thead",
        null,
        el(
          "tr",
          null,
          ...head.map((cell) => (typeof cell === "string" ? el("th", null, cell) : el("th", { class: "num" }, cell[0])))
        )
      ),
      el("tbody", null, ...rows)
    )
  )

// A card's heading, the line under it, and what it shows.
const card = (id: string, title: string, sub: string | null, ...body: ReadonlyArray<Node>) =>
  byId(id).replaceChildren(el("h2", null, title), el("p", { class: "sub" }, sub), ...body)

// ---------------------------------------------------------------------------
// Words and numbers

const numbers = new Intl.NumberFormat()
const compactNumbers = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 })
const count = (value: number) => numbers.format(value)
const big = (value: number) => (Math.abs(value) >= 10_000 ? compactNumbers.format(value) : numbers.format(value))
const plural = (value: number, one: string, many: string) => `${count(value)} ${value === 1 ? one : many}`

const ago = (iso: string, now: number) => {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (seconds < 5) return "just now"
  if (seconds < 60) return `${seconds} s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.round(hours / 24)} days ago`
}

const when = (iso: string, now: number) =>
  el("span", { class: "nowrap", title: new Date(iso).toLocaleString() }, ago(iso, now))

const took = (from: string | null, to: string | null) => {
  if (from === null || to === null) return null
  const ms = Date.parse(to) - Date.parse(from)
  if (ms < 1_000) return `${ms} ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1_000)} s`
}

const shortId = (id: string) => `${id.slice(0, 8)}…`

const nodeLink = (id: string | null) =>
  id === null
    ? el("span", { class: "muted" }, "none")
    : el("a", { class: "mono", href: `/nodes/${encodeURIComponent(id)}`, title: id }, shortId(id))

const purposeWords: Readonly<Record<JobPurpose, string>> = {
  client: "Client",
  canary: "Canary",
  rerun: "Re-run"
}

const errorWords: Readonly<Record<JobErrorCode, string>> = {
  expired: "expired in the queue",
  cancelled: "cancelled",
  attempts_exhausted: "nodes stopped answering",
  model_error: "model error",
  invalid_output: "invalid output",
  timed_out: "timed out"
}

// How far a train job has got: "· step 120 of 500, about 52 min left".
const progressNote = (job: Job) => {
  if (job.progress === null) return undefined
  const { etaSeconds, of, step } = job.progress
  const left =
    etaSeconds === null || step >= of
      ? ""
      : etaSeconds >= 3600
        ? `, ${(etaSeconds / 3600).toFixed(1)} h left`
        : `, ${Math.max(1, Math.round(etaSeconds / 60))} min left`
  return `· ${count(step)}/${count(of)} steps${left}`
}

// "15" for a job price, "15 a step" for a price per step.
const priceText = (price: number, per: "job" | "step") => (per === "step" ? `${count(price)} a step` : count(price))

const swatch = (task: TaskKind) => el("span", { class: "swatch", style: `background: var(--${task})` })
const taskName = (task: TaskKind) => el("span", { class: "nowrap" }, swatch(task), task)

// ---------------------------------------------------------------------------
// Status marks: a colour always comes with an icon and a word.

type Tone = "good" | "warning" | "critical" | "neutral" | "running"

const icon = (tone: Tone) => {
  const size = { width: 12, height: 12, viewBox: "0 0 12 12", "aria-hidden": "true" }
  switch (tone) {
    case "good":
      return svg(
        "svg",
        size,
        svg("circle", { cx: 6, cy: 6, r: 6, fill: "var(--good)" }),
        svg("path", {
          d: "M3.4 6.2 5.2 8 8.6 4.4",
          fill: "none",
          stroke: "#fff",
          "stroke-width": 1.6,
          "stroke-linecap": "round",
          "stroke-linejoin": "round"
        })
      )
    case "warning":
      return svg(
        "svg",
        size,
        svg("path", { d: "M6 .6 11.6 11H.4Z", fill: "var(--warning)", "stroke-linejoin": "round" }),
        svg("path", { d: "M6 4.4v3", stroke: "#0b0b0b", "stroke-width": 1.4, "stroke-linecap": "round" }),
        svg("circle", { cx: 6, cy: 9.1, r: 0.8, fill: "#0b0b0b" })
      )
    case "critical":
      return svg(
        "svg",
        size,
        svg("circle", { cx: 6, cy: 6, r: 6, fill: "var(--critical)" }),
        svg("path", {
          d: "M4 4l4 4M8 4 4 8",
          stroke: "#fff",
          "stroke-width": 1.6,
          "stroke-linecap": "round"
        })
      )
    case "running":
      return svg(
        "svg",
        size,
        svg("circle", { cx: 6, cy: 6, r: 5, fill: "none", stroke: "var(--neutral)", "stroke-width": 1.5 }),
        svg("path", { d: "M6 1a5 5 0 0 1 0 10Z", fill: "var(--neutral)" })
      )
    case "neutral":
      return svg(
        "svg",
        size,
        svg("circle", { cx: 6, cy: 6, r: 5, fill: "none", stroke: "var(--neutral)", "stroke-width": 1.5 })
      )
  }
}

const status = (tone: Tone, words: string, extra?: string) =>
  el("span", { class: "status" }, icon(tone), words, extra === undefined ? null : el("span", { class: "muted" }, extra))

const standingMark = (standing: NodeStanding, strikes: number) => {
  const strikesNote = strikes > 0 ? `· ${plural(strikes, "strike", "strikes")}` : undefined
  switch (standing) {
    case "active":
      return status("good", "Active", strikesNote)
    case "probation":
      return status("neutral", "Probation", strikesNote)
    case "quarantined":
      return status("warning", "Quarantined", strikesNote)
    case "banned":
      return status("critical", "Banned", strikesNote)
  }
}

const jobMark = (job: Job) => {
  switch (job.status) {
    case "queued":
      return status("neutral", "Waiting", progressNote(job))
    case "leased":
      return status("running", "Running", progressNote(job))
    case "failed": {
      const words = job.error === null ? undefined : errorWords[job.error]
      if (job.error === "cancelled") return status("neutral", "Cancelled")
      if (job.error === "expired") return status("warning", "Failed", words)
      return status("critical", "Failed", words)
    }
    case "done":
      switch (job.verification) {
        case "failed":
          return status("critical", "Failed its check")
        case "disputed":
          return status("warning", "Done", "· disputed")
        case "pending":
          return status("good", "Done", "· being checked")
        case "passed":
          return status("good", "Done", "· checked")
        case "unchecked":
          return status("good", "Done")
      }
  }
}

const checkMark = (check: Check) => {
  switch (check.outcome) {
    case "passed":
      return status("good", "Passed")
    case "failed":
      return status("critical", "Failed", check.slashed > 0 ? `· slashed ${count(check.slashed)}` : undefined)
    case "disputed":
      return status("warning", "Disputed")
  }
}

const seenMark = (node: MeshNode, now: number) =>
  node.online
    ? status("good", node.busy ? "Running a job" : "Online")
    : el(
        "span",
        { class: "status muted", title: new Date(node.lastSeenAt).toLocaleString() },
        icon("neutral"),
        ago(node.lastSeenAt, now)
      )

// ---------------------------------------------------------------------------
// Sections

const tile = (label: string, value: string, note: Child) =>
  el(
    "div",
    { class: "tile" },
    el("div", { class: "label" }, label),
    el("div", { class: "value" }, value),
    el("div", { class: "note" }, note)
  )

const sum = <A>(items: ReadonlyArray<A>, pick: (item: A) => number) =>
  items.reduce((total, item) => total + pick(item), 0)

const renderTiles = (report: Report) => {
  const online = report.nodes.filter((node) => node.online)
  const busy = online.filter((node) => node.busy).length
  const counts = report.jobs.counts
  const { passed, failed, disputed } = report.checks.lastDay
  const failedJobs = sum(counts, (row) => row.failedLastDay)
  byId("tiles").replaceChildren(
    tile(
      "Nodes online",
      count(online.length),
      `of ${plural(report.nodes.length, "node", "nodes")} seen${busy > 0 ? ` · ${count(busy)} running a job` : ""}`
    ),
    tile(
      "Jobs waiting",
      count(sum(counts, (row) => row.queued)),
      `${count(sum(counts, (row) => row.running))} running now`
    ),
    tile(
      "Jobs done in 24 h",
      big(sum(counts, (row) => row.doneLastDay)),
      failedJobs > 0
        ? status("critical", `${count(failedJobs)} failed`)
        : `${big(sum(counts, (row) => row.done))} since the start`
    ),
    tile(
      "Checks in 24 h",
      count(passed + failed + disputed),
      failed > 0
        ? status("critical", `${count(failed)} failed`)
        : disputed > 0
          ? status("warning", `${count(disputed)} disputed`)
          : passed > 0
            ? status("good", "all passed")
            : "none yet"
    ),
    tile("Paid to nodes", big(report.credits.paidToNodes), `${big(report.credits.fees)} kept as fees`)
  )
}

// Jobs finished per hour, stacked by kind.
let lastHours: ReadonlyArray<Hour> = []

const niceStep = (max: number) => {
  const rough = max / 4
  const magnitude = 10 ** Math.floor(Math.log10(rough))
  const step = [1, 2, 5, 10].map((m) => m * magnitude).find((candidate) => candidate >= rough) ?? 10 * magnitude
  return Math.max(1, step)
}

const hourLabel = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
const axisLabel = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric" })

const drawChart = (holder: HTMLElement, tooltip: HTMLElement, hours: ReadonlyArray<Hour>) => {
  const width = Math.max(280, holder.clientWidth)
  const height = 200
  const margin = { top: 8, right: 4, bottom: 22, left: 32 }
  const plotWidth = width - margin.left - margin.right
  const plotHeight = height - margin.top - margin.bottom
  const totals = hours.map((hour) => sum(tasks, (task) => hour.done[task]))
  const max = Math.max(0, ...totals)
  const step = niceStep(max)
  const top = Math.max(step * Math.ceil(max / step), 4)
  const y = (value: number) => margin.top + plotHeight - (value / top) * plotHeight
  const slot = plotWidth / Math.max(1, hours.length)
  const barWidth = Math.min(24, slot * 0.62)

  const chart = svg("svg", {
    width,
    height,
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": `Jobs finished per hour over the last 24 hours: ${count(sum(totals, (total) => total))} in all, at most ${count(max)} in one hour.`
  })
  for (let value = 0; value <= top; value += step) {
    const at = y(value)
    if (value > 0)
      chart.append(svg("line", { class: "gridline", x1: margin.left, x2: width - margin.right, y1: at, y2: at }))
    chart.append(svg("text", { class: "tick", x: margin.left - 8, y: at + 4, "text-anchor": "end" }, count(value)))
  }

  hours.forEach((hour, index) => {
    const x = margin.left + index * slot + (slot - barWidth) / 2
    let base = y(0)
    const present = tasks.filter((task) => hour.done[task] > 0)
    present.forEach((task, at) => {
      const full = (hour.done[task] / top) * plotHeight
      // A 2px gap of surface between stacked parts.
      const gap = at > 0 ? 2 : 0
      const h = Math.max(1, full - gap)
      const topEdge = base - gap - h
      if (at === present.length - 1) {
        const r = Math.min(4, h, barWidth / 2)
        chart.append(
          svg("path", {
            fill: `var(--${task})`,
            d: `M${x},${topEdge + h}V${topEdge + r}Q${x},${topEdge} ${x + r},${topEdge}H${x + barWidth - r}Q${x + barWidth},${topEdge} ${x + barWidth},${topEdge + r}V${topEdge + h}Z`
          })
        )
      } else {
        chart.append(svg("rect", { fill: `var(--${task})`, x, y: topEdge, width: barWidth, height: h }))
      }
      base = topEdge
    })
    const local = new Date(hour.hour)
    if (local.getMinutes() === 0 && local.getHours() % 6 === 0) {
      chart.append(
        svg(
          "text",
          { class: "tick", x: x + barWidth / 2, y: height - 6, "text-anchor": "middle" },
          axisLabel(hour.hour)
        )
      )
    }
  })
  chart.append(svg("line", { class: "baseline", x1: margin.left, x2: width - margin.right, y1: y(0), y2: y(0) }))
  if (max === 0) {
    chart.append(
      svg(
        "text",
        { class: "nothing", x: margin.left + plotWidth / 2, y: margin.top + plotHeight / 2, "text-anchor": "middle" },
        "No jobs finished in the last 24 hours"
      )
    )
  }

  // One hover and focus target per hour, the full height of the plot.
  hours.forEach((hour, index) => {
    const end = new Date(Date.parse(hour.hour) + 3_600_000).toISOString()
    const label = `${hourLabel(hour.hour)}–${hourLabel(end)}`
    const hit = svg("rect", {
      class: "hit",
      x: margin.left + index * slot,
      y: margin.top,
      width: slot,
      height: plotHeight,
      tabindex: 0,
      "aria-label": `${label}: ${tasks.map((task) => `${hour.done[task]} ${task}`).join(", ")}, ${hour.failed} failed`
    })
    const show = () => {
      tooltip.replaceChildren(
        el("div", { class: "title" }, index === hours.length - 1 ? `${label} (so far)` : label),
        ...tasks.map((task) =>
          el(
            "div",
            { class: "line" },
            el("span", { class: "key", style: `background: var(--${task})` }),
            el("strong", null, count(hour.done[task])),
            el("span", null, task)
          )
        ),
        el(
          "div",
          { class: "line" },
          el("span", null),
          el("strong", null, count(hour.failed)),
          el("span", null, "failed")
        )
      )
      tooltip.hidden = false
      const barTop = y(totals[index] ?? 0)
      const centre = margin.left + index * slot + slot / 2
      const left = Math.min(Math.max(0, centre - tooltip.offsetWidth / 2), width - tooltip.offsetWidth)
      tooltip.style.left = `${left}px`
      tooltip.style.top = `${Math.max(0, barTop - tooltip.offsetHeight - 10)}px`
    }
    const hide = () => {
      tooltip.hidden = true
    }
    hit.addEventListener("pointerenter", show)
    hit.addEventListener("pointerleave", hide)
    hit.addEventListener("focus", show)
    hit.addEventListener("blur", hide)
    chart.append(hit)
  })
  holder.replaceChildren(chart, tooltip)
}

const renderActivity = (report: Report) => {
  lastHours = report.jobs.hourly
  const holder = el("div", { class: "chart" })
  const tooltip = el("div", { class: "tooltip", hidden: "" })
  const numbersTable = table(
    ["Hour", ["echo", "num"], ["image", "num"], ["search", "num"], ["train", "num"], ["failed", "num"]],
    [...report.jobs.hourly]
      .reverse()
      .map((hour) =>
        el(
          "tr",
          null,
          el("td", null, hourLabel(hour.hour)),
          ...tasks.map((task) => el("td", { class: "num" }, count(hour.done[task]))),
          el("td", { class: "num" }, count(hour.failed))
        )
      )
  )
  const open = byId("activity").querySelector("details")?.open ?? false
  const details = el("details", { class: "table-view" }, el("summary", null, "Show the numbers"), numbersTable)
  details.open = open
  card(
    "activity",
    "Jobs finished per hour",
    "The last 24 hours, by kind. Checks the network runs on nodes are included.",
    el("div", { class: "legend" }, ...tasks.map((task) => taskName(task))),
    holder,
    details
  )
  drawChart(holder, tooltip, report.jobs.hourly)
}

const renderQueue = (report: Report) => {
  const rows = report.prices.tasks.map(({ per, price, task }) => {
    const mine = report.jobs.counts.filter((row) => row.task === task)
    return el(
      "tr",
      null,
      el("td", null, taskName(task)),
      el("td", { class: "num" }, count(sum(mine, (row) => row.queued))),
      el("td", { class: "num" }, count(sum(mine, (row) => row.running))),
      el("td", { class: "num" }, count(sum(mine, (row) => row.doneLastDay))),
      el("td", { class: "num" }, count(sum(mine, (row) => row.failedLastDay))),
      el("td", { class: "num" }, priceText(price, per))
    )
  })
  const checks = report.jobs.counts.filter((row) => row.purpose !== "client")
  const checksWaiting = sum(checks, (row) => row.queued + row.running)
  card(
    "queue",
    "Queue",
    "Jobs by kind: now, and over the last 24 hours.",
    table(["Kind", ["Waiting", "num"], ["Running", "num"], ["Done", "num"], ["Failed", "num"], ["Price", "num"]], rows),
    el(
      "p",
      { class: "facts" },
      checksWaiting > 0
        ? `${plural(checksWaiting, "of the jobs waiting or running is a check", "of the jobs waiting or running are checks")}. `
        : "",
      `Prices are in credits. An image in the style of a LoRA costs ${count(report.prices.loraImagePrice)}. ` +
        `The network keeps ${report.prices.feePercent}% of each and the node gets the rest.`
    )
  )
}

const renderNodes = (report: Report, now: number) => {
  if (report.nodes.length === 0) {
    card(
      "nodes",
      "Nodes",
      null,
      el(
        "p",
        { class: "empty" },
        "No node has joined yet. Run ",
        el("code", null, "bun run worker"),
        " on a machine to join."
      )
    )
    return
  }
  const rows = report.nodes.map((node) => {
    const models = node.models.map((model) => `${model.task}: ${model.name}`).join(", ")
    return el(
      "tr",
      null,
      el("td", null, nodeLink(node.nodeId)),
      el("td", null, node.device ?? el("span", { class: "muted" }, "not given")),
      el(
        "td",
        models === "" ? null : { title: models },
        node.tasks.length === 0 ? el("span", { class: "muted" }, "nothing") : node.tasks.join(", ")
      ),
      el("td", null, standingMark(node.standing, node.strikes)),
      el("td", null, seenMark(node, now)),
      el("td", { class: "num" }, count(node.jobsDone)),
      el("td", { class: "num" }, `${count(node.passed)} / ${count(node.failed)} / ${count(node.disputed)}`),
      el("td", { class: "num" }, count(node.balance))
    )
  })
  const online = report.nodes.filter((node) => node.online).length
  card(
    "nodes",
    "Nodes",
    `${plural(report.nodes.length, "node", "nodes")} seen, ${count(online)} online. A node is online when it asked for work in the last minute. Checks are passed / failed / disputed.`,
    table(["Node", "Device", "Runs", "Standing", "Seen", ["Jobs", "num"], ["Checks", "num"], ["Balance", "num"]], rows)
  )
}

const renderJobs = (report: Report, now: number) => {
  const jobs = report.jobs.recent
  card(
    "jobs",
    "Recent jobs",
    "The 25 newest. What was asked, what came back and who asked are not shown.",
    jobs.length === 0
      ? el("p", { class: "empty" }, "No jobs yet.")
      : table(
          ["When", "Kind", "For", "Status", "Node", ["Took", "num"]],
          jobs.map((job) =>
            el(
              "tr",
              null,
              el("td", null, when(job.createdAt, now)),
              el("td", null, taskName(job.task)),
              el("td", null, purposeWords[job.purpose]),
              el("td", null, jobMark(job)),
              el("td", null, nodeLink(job.nodeId)),
              el("td", { class: "num" }, took(job.startedAt, job.completedAt) ?? el("span", { class: "muted" }, "–"))
            )
          )
        )
  )
}

const renderChecks = (report: Report, now: number) => {
  const checks = report.checks.recent
  card(
    "checks",
    "Recent checks",
    "Canaries and re-runs, newest first. Every check is also at /checks.",
    checks.length === 0
      ? el("p", { class: "empty" }, "No checks yet. A node gets its first canary when it joins.")
      : table(
          ["When", "Node", "Check", "Outcome", "Detail"],
          checks.map((check) =>
            el(
              "tr",
              null,
              el("td", null, when(check.createdAt, now)),
              el("td", null, nodeLink(check.nodeId)),
              el(
                "td",
                { class: "nowrap" },
                swatch(check.task),
                `${check.task} ${check.kind === "rerun" ? "re-run" : "canary"}`
              ),
              el("td", null, checkMark(check)),
              el("td", { class: "detail" }, check.detail)
            )
          )
        )
  )
}

const renderCredits = (report: Report) => {
  const credits = report.credits
  const figure = (label: string, value: number) => el("div", null, el("dt", null, label), el("dd", null, count(value)))
  card(
    "credits",
    "Credits",
    "Totals over the whole ledger.",
    el(
      "dl",
      { class: "figures" },
      figure("Given to new accounts", credits.issued),
      figure("Granted to clients", credits.granted),
      figure("Held for jobs in flight", credits.held),
      figure("Paid to nodes", credits.paidToNodes),
      figure("Kept as fees", credits.fees),
      figure("Refunded", credits.refunded),
      figure("Slashed and burned", credits.slashed)
    ),
    el(
      "p",
      { class: "facts" },
      `${plural(credits.users, "user account holds", "user accounts hold")} ${count(credits.userBalances)}, ` +
        (credits.clients > 0
          ? `${plural(credits.clients, "client app holds", "client apps hold")} ${count(credits.clientBalances)}, `
          : "") +
        `nodes hold ${count(credits.nodeBalances)}, and the treasury holds ${count(credits.treasury)} (fees in, canaries out). `,
      `Prices: ${report.prices.tasks.map(({ per, price, task }) => `${task} ${priceText(price, per)}`).join(", ")}. New accounts start with ${count(report.prices.starterCredits)}.`
    )
  )
}

const renderFooter = (report: Report) => {
  const link = (path: string) => el("a", { href: path }, path)
  byId("footer").replaceChildren(
    el(
      "span",
      null,
      report.version === null
        ? "Coordinator"
        : el("span", null, "Coordinator ", el("code", { title: report.version }, report.version.slice(0, 7)))
    ),
    el("span", null, `Refreshes every ${refreshEvery / 1000} s`),
    el(
      "span",
      null,
      "JSON: ",
      link("/status"),
      " · ",
      link("/network"),
      " · ",
      link("/checks"),
      " · ",
      link("/openapi.json")
    )
  )
}

const render = (report: Report) => {
  const now = Date.parse(report.generatedAt)
  renderTiles(report)
  renderActivity(report)
  renderQueue(report)
  renderNodes(report, now)
  renderJobs(report, now)
  renderChecks(report, now)
  renderCredits(report)
  renderFooter(report)
}

// ---------------------------------------------------------------------------
// Staying live

let lastUpdate: number | null = null
let failure: string | null = null
let timer: ReturnType<typeof setTimeout> | undefined

const showLive = () => {
  const live = byId("live")
  const since = lastUpdate === null ? null : ago(new Date(lastUpdate).toISOString(), Date.now())
  live.dataset["state"] = failure !== null ? "error" : lastUpdate === null ? "connecting" : "live"
  byId("live-text").textContent =
    failure !== null
      ? `Can't reach the coordinator${since === null ? "" : ` · last update ${since}`}`
      : since === null
        ? "Connecting…"
        : `Live · updated ${since}`
  const problem = byId("problem")
  problem.hidden = failure === null
  problem.textContent = failure === null ? "" : `${failure}. Trying again every ${refreshEvery / 1000} seconds.`
}

const refresh = async () => {
  clearTimeout(timer)
  try {
    const response = await fetch("/status", { cache: "no-store", headers: { accept: "application/json" } })
    if (!response.ok) throw new Error(`The coordinator answered ${response.status}`)
    const report = (await response.json()) as Report
    render(report)
    lastUpdate = Date.now()
    failure = null
    document.querySelector("main")?.classList.remove("stale")
  } catch (error) {
    failure =
      error instanceof Error && error.message.startsWith("The coordinator")
        ? error.message
        : "The coordinator did not answer"
    // Keep what is on screen, faded, until the next report arrives.
    if (lastUpdate !== null) document.querySelector("main")?.classList.add("stale")
  }
  showLive()
  if (!document.hidden) timer = setTimeout(refresh, refreshEvery)
}

// Nothing is fetched while the tab is hidden. Coming back refreshes at once.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearTimeout(timer)
  else void refresh()
})

// The chart is drawn to the pixel width it has.
let resizeFrame = 0
new ResizeObserver(() => {
  cancelAnimationFrame(resizeFrame)
  resizeFrame = requestAnimationFrame(() => {
    const holder = byId("activity").querySelector<HTMLElement>(".chart")
    const tooltip = holder?.querySelector<HTMLElement>(".tooltip")
    if (holder && tooltip && lastHours.length > 0) drawChart(holder, tooltip, lastHours)
  })
}).observe(byId("activity"))

setInterval(showLive, 1_000)
void refresh()
