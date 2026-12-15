import { afterAll, beforeEach, expect, test } from "bun:test"
import { type Assignment, MeshStatus, type NodeId } from "@impossible-mesh/protocol"
import { DateTime, Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { SqlClient } from "effect/sql"
import { DashboardRoutes } from "../src/Dashboard.ts"
import { Ledger } from "../src/Ledger.ts"
import { TREASURY_ACCOUNT_ID } from "../src/Migrations.ts"
import { clientFor, makeHarness, makeNode, reset, signUp } from "./support.ts"

const { run, dispose } = makeHarness()
beforeEach(() => run(reset))
afterAll(dispose)

const echo = (text: string) => ({ task: "echo", text }) as const
const hourMillis = 3_600_000

const required = <A>(value: A | null | undefined): A => {
  expect(value).toBeDefined()
  expect(value).not.toBeNull()
  return value as A
}

test("an empty network reports nothing, with every hour of the last day", () =>
  run(
    Effect.gen(function* () {
      const anyone = yield* clientFor("")
      const now = Date.now()
      const status = yield* anyone.status()

      expect(status.nodes).toEqual([])
      expect(status.jobs.counts).toEqual([])
      expect(status.jobs.recent).toEqual([])
      expect(status.checks).toEqual({ lastDay: { passed: 0, failed: 0, disputed: 0 }, recent: [] })
      expect(status.credits).toEqual({
        issued: 0,
        granted: 0,
        held: 0,
        paidToNodes: 0,
        fees: 0,
        refunded: 0,
        slashed: 0,
        userBalances: 0,
        users: 0,
        clientBalances: 0,
        clients: 0,
        nodeBalances: 0,
        treasury: 0
      })
      expect(status.version).toBeNull()
      expect(status.prices.tasks.map(({ task, price }) => [task, price])).toEqual([
        ["echo", 10],
        ["image", 50],
        ["search", 20],
        ["train", 15]
      ])

      // 24 hours, one after the other, ending with the hour under way.
      const hours = status.jobs.hourly.map((hour) => hour.hour.epochMilliseconds)
      expect(hours).toHaveLength(24)
      expect(hours.at(-1)).toBe(Math.floor(now / hourMillis) * hourMillis)
      expect(hours.slice(1).every((hour, index) => hour - hours[index]! === hourMillis)).toBe(true)
      expect(status.jobs.hourly.every((hour) => hour.failed === 0 && hour.done.echo === 0)).toBe(true)
    })
  ))

test("the report shows nodes, jobs, credits and checks, and nothing a client asked for", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const ledger = yield* Ledger
      const anyone = yield* clientFor("")
      const { account, client } = yield* signUp

      // A working node runs one client job.
      const worker = yield* makeNode({ tasks: ["echo"], device: "Apple M1 Max, 64 GB" })
      const done = yield* client.jobs.submit({ payload: { input: echo("a private text") } })
      const assignment = required(yield* worker.poll())
      expect(assignment.jobId).toBe(done.id)
      yield* worker.finish(assignment)

      // Two jobs wait: one that a node could take, and an image nobody can make.
      const waiting = yield* client.jobs.submit({ payload: { input: echo("second") } })
      const prompt = "a private prompt about a lighthouse"
      const image = yield* client.jobs.submit({
        payload: { input: { task: "image", prompt, width: 256, height: 256 } }
      })

      // A new node fails its canary and is quarantined.
      const cheat = yield* makeNode({ tasks: ["echo"] }, { standing: "new" })
      const canary: Assignment = required(yield* cheat.poll())
      if (canary.input.task !== "echo") throw new Error("expected an echo canary")
      yield* cheat.hand(canary, { task: "echo", text: `${canary.input.text}!` })

      // A node that was last seen two hours ago.
      const sleeper = (yield* makeNode({ tasks: ["image"] })).nodeId
      yield* sql`UPDATE nodes SET last_seen_at = now() - interval '2 hours' WHERE id = ${sleeper}`

      const status = yield* anyone.status()

      // Nodes, most recently seen first, with the same record /nodes/:id has.
      expect(status.nodes.map((node) => [node.nodeId, node.online])).toEqual([
        [cheat.nodeId, true],
        [worker.nodeId, true],
        [sleeper, false]
      ])
      for (const node of status.nodes) {
        const report = yield* anyone.node({ params: { id: node.nodeId } })
        expect(node).toMatchObject({
          standing: report.standing,
          strikes: report.strikes,
          passed: report.passed,
          failed: report.failed,
          disputed: report.disputed,
          jobsDone: report.jobsDone,
          balance: report.balance,
          device: report.device,
          tasks: report.tasks
        })
      }
      const byId = (id: NodeId) => required(status.nodes.find((node) => node.nodeId === id))
      expect(byId(worker.nodeId)).toMatchObject({ standing: "active", jobsDone: 1, balance: 9, busy: false })
      expect(byId(cheat.nodeId)).toMatchObject({ standing: "quarantined", strikes: 1, failed: 1, balance: -91 })

      // Jobs by kind and purpose.
      const counts = (task: string, purpose: string) =>
        status.jobs.counts.find((row) => row.task === task && row.purpose === purpose)
      expect(counts("echo", "client")).toEqual({
        task: "echo",
        purpose: "client",
        queued: 1,
        running: 0,
        done: 1,
        failed: 0,
        doneLastDay: 1,
        failedLastDay: 0
      })
      expect(counts("echo", "canary")).toMatchObject({ queued: 0, done: 1, doneLastDay: 1 })
      expect(counts("image", "client")).toMatchObject({ queued: 1, done: 0 })

      // Both finished echo jobs fall in the hour under way.
      expect(status.jobs.hourly.at(-1)?.done).toEqual({ echo: 2, image: 0, search: 0, train: 0 })
      expect(status.jobs.hourly.slice(0, -1).every((hour) => hour.done.echo === 0)).toBe(true)

      // The newest jobs first, with where they ran and how long it took.
      expect(status.jobs.recent.map((job) => [job.jobId, job.purpose, job.status])).toEqual([
        [canary.jobId, "canary", "done"],
        [image.id, "client", "queued"],
        [waiting.id, "client", "queued"],
        [done.id, "client", "done"]
      ])
      const finished = required(status.jobs.recent.find((job) => job.jobId === done.id))
      expect(finished).toMatchObject({ nodeId: worker.nodeId, device: "Apple M1 Max, 64 GB", price: 10, error: null })
      expect(finished.startedAt).not.toBeNull()
      expect(finished.completedAt).not.toBeNull()
      expect(status.jobs.recent.find((job) => job.jobId === canary.jobId)?.verification).toBe("failed")

      // Credits: the client's 100, two jobs paid out, two held, one slash.
      expect(status.credits).toEqual({
        issued: 100,
        granted: 0,
        held: 60,
        paidToNodes: 18,
        fees: 2,
        refunded: 10,
        slashed: 100,
        userBalances: yield* ledger.balance(account.accountId),
        users: 1,
        clientBalances: 0,
        clients: 0,
        nodeBalances: 9 - 91,
        treasury: yield* ledger.balance(TREASURY_ACCOUNT_ID)
      })
      expect(status.credits.userBalances).toBe(100 - 10 - 10 - 50)

      expect(status.checks.lastDay).toEqual({ passed: 0, failed: 1, disputed: 0 })
      expect(status.checks.recent).toEqual((yield* anyone.checks({ query: {} })).checks)

      // Open to anyone, so no prompt, no output and no account.
      const json = JSON.stringify(yield* Schema.encodeEffect(Schema.toCodecJson(MeshStatus))(status))
      expect(json).not.toContain(prompt)
      expect(json).not.toContain("a private text")
      expect(json).not.toContain(account.accountId)
      expect(json).not.toContain(canary.input.text)
    })
  ))

test("a job that went back in the queue and a job that failed are counted where they belong", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const anyone = yield* clientFor("")
      const { client } = yield* signUp
      const worker = yield* makeNode()
      const job = yield* client.jobs.submit({ payload: { input: echo("hi") } })
      required(yield* worker.poll())

      // While it runs, the node is busy.
      const running = yield* anyone.status()
      expect(running.nodes[0]?.busy).toBe(true)
      expect(running.jobs.counts[0]).toMatchObject({ queued: 0, running: 1 })
      expect(running.jobs.recent[0]).toMatchObject({ status: "leased", nodeId: worker.nodeId })

      yield* client.jobs.cancel({ params: { id: job.id } })
      // A job that failed an hour ago counts in that hour.
      yield* sql`UPDATE jobs SET completed_at = completed_at - interval '1 hour' WHERE id = ${job.id}`
      const after = yield* anyone.status()
      expect(after.jobs.counts[0]).toMatchObject({ running: 0, failed: 1, failedLastDay: 1 })
      expect(after.jobs.recent[0]).toMatchObject({ status: "failed", error: "cancelled" })
      expect(after.jobs.hourly.at(-2)?.failed).toBe(1)
      expect(after.jobs.hourly.at(-1)?.failed).toBe(0)
      expect(after.credits).toMatchObject({ held: 0, refunded: 10 })
      expect(DateTime.isDateTime(after.generatedAt)).toBe(true)
    })
  ))

test("the coordinator serves the dashboard page and its script", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(DashboardRoutes.pipe(Layer.provide(HttpServer.layerServices)))
  try {
    const page = await handler(new Request("http://mesh.test/"))
    expect(page.status).toBe(200)
    expect(page.headers.get("content-type")).toContain("text/html")
    expect(await page.text()).toContain('<script type="module" src="/dashboard.js"></script>')

    const script = await handler(new Request("http://mesh.test/dashboard.js"))
    expect(script.status).toBe(200)
    expect(script.headers.get("content-type")).toContain("text/javascript")
    const code = await script.text()
    expect(code).toContain("/status")
    // Built for the browser: the types are gone and nothing is imported.
    expect(code).not.toContain("import ")
  } finally {
    await dispose()
  }
})
