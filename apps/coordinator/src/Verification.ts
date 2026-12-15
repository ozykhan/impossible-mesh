import {
  type AccountId,
  type Capabilities,
  Check,
  CheckKind,
  type CheckOutcome,
  type ImageInput,
  JobId,
  JobInput,
  JobOutput,
  NodeId,
  NodeNotFound,
  type NodeReport,
  NodeStanding,
  SearchDefaultLimit,
  TaskKind
} from "@impossible-mesh/protocol"
import { Context, DateTime, Duration, Effect, Layer, Option, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import { SqlClient } from "effect/sql"
import { Accounts } from "./Accounts.ts"
import {
  compare,
  decodeExpected,
  decodeFingerprint,
  type Expected,
  type Fingerprint,
  judgeCanary as judgeCanaryResult,
  type Tolerance
} from "./Fingerprint.ts"
import { Ledger } from "./Ledger.ts"
import { TREASURY_ACCOUNT_ID } from "./Migrations.ts"
import { ImageSettings, LedgerSettings, VerificationSettings } from "./Settings.ts"

// What image canaries ask for: busy scenes, because a picture with little in
// it hashes less reliably.
export const canaryPrompts: ReadonlyArray<string> = [
  "a lighthouse on a rocky coast at dusk, waves breaking",
  "a bowl of lemons and limes on a blue tiled table",
  "a red bicycle leaning against an old brick wall covered in ivy",
  "a snowy mountain cabin at night with warm light in the windows",
  "a barn owl sitting on a mossy branch in a forest",
  "a market street in the rain with neon signs and umbrellas",
  "a sailboat on a calm lake at sunrise with mist over pine trees",
  "a cup of coffee next to an open book and reading glasses on a wooden desk"
]

// What search canaries ask for, and a site the results must include. Each is
// the official site of something well known, which any honest search finds.
export const canarySearches: ReadonlyArray<{ readonly query: string; readonly host: string }> = [
  { query: "python programming language", host: "python.org" },
  { query: "rust programming language", host: "rust-lang.org" },
  { query: "postgresql database", host: "postgresql.org" },
  { query: "linux kernel archives", host: "kernel.org" },
  { query: "wikipedia the free encyclopedia", host: "wikipedia.org" },
  { query: "mozilla firefox browser", host: "mozilla.org" },
  { query: "node.js javascript runtime", host: "nodejs.org" },
  { query: "debian linux distribution", host: "debian.org" }
]

// The steps every image canary asks for, so that all nodes make it the same
// way. FLUX.2 klein is made for 4.
export const canarySteps = 4

// A finished job as verification sees it.
const MemberRow = Schema.Struct({
  id: JobId,
  account_id: Schema.String,
  task: TaskKind,
  purpose: Schema.Literals(["client", "canary", "rerun"]),
  price: Schema.Int,
  status: Schema.String,
  input: JobInput,
  output: Schema.NullOr(JobOutput),
  completed_by: Schema.NullOr(NodeId),
  allowed_nodes: Schema.NullOr(Schema.Array(NodeId)),
  fingerprint: Schema.NullOr(Schema.Unknown),
  canary_id: Schema.NullOr(Schema.String),
  rerun_of: Schema.NullOr(JobId),
  verification: Schema.String
})
type MemberRow = typeof MemberRow.Type

const decodeMembers = Schema.decodeUnknownEffect(Schema.Array(MemberRow))

// A finished result with the fingerprint it is compared by.
interface Member {
  readonly row: MemberRow
  readonly node: NodeId
  readonly fingerprint: Fingerprint
}

const CheckRow = Schema.Struct({
  id: Schema.FiniteFromString,
  job_id: JobId,
  node_id: NodeId,
  task: TaskKind,
  kind: CheckKind,
  outcome: Schema.Literals(["passed", "failed", "disputed"]),
  detail: Schema.String,
  slashed: Schema.Int,
  standing: NodeStanding,
  created_at: Schema.DateTimeUtcFromDate
})

const decodeChecks = Schema.decodeUnknownEffect(Schema.Array(CheckRow))

const NodeReportRow = Schema.Struct({
  id: NodeId,
  standing: NodeStanding,
  strikes: Schema.Int,
  capabilities: Schema.Struct({
    tasks: Schema.Array(Schema.String),
    device: Schema.optional(Schema.String)
  }),
  first_seen_at: Schema.DateTimeUtcFromDate,
  last_seen_at: Schema.DateTimeUtcFromDate,
  passed: Schema.Int,
  failed: Schema.Int,
  disputed: Schema.Int,
  jobs_done: Schema.Int,
  balance: Schema.FiniteFromString
})

const decodeNodeReport = Schema.decodeUnknownEffect(NodeReportRow)
const isTaskKind = Schema.is(TaskKind)

const CanaryRow = Schema.Struct({
  id: Schema.String,
  input: JobInput,
  expected: Schema.NullOr(Schema.Unknown)
})
const decodeCanaries = Schema.decodeUnknownEffect(Schema.Array(CanaryRow))

// The canary a node is given: one that exists already, or one to make.
interface CanaryChoice {
  readonly id: Option.Option<string>
  readonly input: JobInput
  // Known from the start, for an echo or search canary.
  readonly expected: Option.Option<Expected>
}

// Checking that nodes return what they were asked for.
//
// Canaries are jobs with a known answer that the network pays for and hands
// to a node like any other job. A new node gets only canaries until it passes
// one, and so does a node that failed a check. An active node gets one now
// and then.
//
// Re-runs: a share of client jobs is run again on another node and the two
// results are compared. If they disagree, a third node breaks the tie. The
// node in the minority failed its check.
//
// A failed check slashes the node, refunds whoever paid for the job, and puts
// the node in quarantine. The second one bans it.
export class Verification extends Context.Service<
  Verification,
  {
    // Where a node stands, if it has been seen.
    standing(
      nodeId: NodeId
    ): Effect.Effect<Option.Option<{ readonly standing: NodeStanding; readonly strikes: number }>>
    // Queue a canary for the node, if it is due one. Only that node can take
    // it.
    prepareCanary(nodeId: NodeId, capabilities: Capabilities): Effect.Effect<void>
    // Judge what can be judged now that the job is done. Call it in the
    // transaction that marks the job done.
    judge(jobId: JobId): Effect.Effect<void>
    // Settle re-runs that stalled: a re-run that failed or expired is tried
    // again on another node, or the job is left unchecked.
    readonly sweep: Effect.Effect<number>
    // The latest checks, or one node's.
    checks(nodeId: Option.Option<NodeId>): Effect.Effect<ReadonlyArray<Check>>
    node(nodeId: NodeId): Effect.Effect<NodeReport, NodeNotFound>
  }
>()("@impossible-mesh/coordinator/Verification") {
  static readonly layer = Layer.effect(
    Verification,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const random = yield* SecureRandom.SecureRandom
      const accounts = yield* Accounts
      const ledger = yield* Ledger

      const nodeJson = (nodeId: NodeId) => JSON.stringify([nodeId])

      // A uniformly random whole number below `bound`.
      const randomBelow = Effect.fnUntraced(function* (bound: number) {
        const bytes = yield* random.randomBytes(4)
        return Math.floor((new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0) / 2 ** 32) * bound)
      })

      const standing = Effect.fn("Verification.standing")(function* (nodeId: NodeId) {
        const rows = yield* sql<{ standing: NodeStanding; strikes: number }>`
          SELECT standing, strikes FROM nodes WHERE id = ${nodeId}
        `
        return Option.fromUndefinedOr(rows[0])
      }, Effect.orDie)

      // Queue a job the network pays for. It looks like any other job to the
      // node that takes it.
      const queueCheckJob = Effect.fnUntraced(function* (job: {
        readonly purpose: "canary" | "rerun"
        readonly input: JobInput
        readonly canaryId?: string
        readonly rerunOf?: JobId
        readonly allowedNodes: ReadonlyArray<NodeId> | null
        readonly excludedNodes: ReadonlyArray<NodeId> | null
      }) {
        const prices = (yield* LedgerSettings).prices
        const settings = yield* VerificationSettings
        const id = (yield* random.uuidV4()) as JobId
        const now = yield* DateTime.now
        const price = prices[job.input.task]
        yield* sql`
          INSERT INTO jobs (
            id, account_id, task, input, status, created_at, price, expires_at, allowed_nodes, excluded_nodes,
            purpose, canary_id, rerun_of
          )
          VALUES (
            ${id}, ${TREASURY_ACCOUNT_ID}, ${job.input.task}, ${JSON.stringify(job.input)}::jsonb, 'queued',
            ${DateTime.toDate(now)}, ${price},
            ${DateTime.toDate(DateTime.addDuration(now, settings.checkExpiry))},
            ${job.allowedNodes === null ? null : JSON.stringify(job.allowedNodes)}::jsonb,
            ${job.excludedNodes === null ? null : JSON.stringify(job.excludedNodes)}::jsonb,
            ${job.purpose}, ${job.canaryId ?? null}, ${job.rerunOf ?? null}
          )
        `
        // The treasury may go below zero: checks are what the network spends
        // its fees on, and it keeps checking when the fees run short.
        yield* ledger.append({ accountId: TREASURY_ACCOUNT_ID, kind: "hold", amount: -price, jobId: id })
        return id
      })

      // Image canaries the node has not had, for its model: ones whose answer
      // is known, or ones another node has made or is making, whose answer
      // this node can help settle. Those already made come first.
      const imageCanaries = Effect.fnUntraced(function* (
        nodeId: NodeId,
        model: string,
        which: "confirmed" | "building"
      ) {
        const rows = yield* sql`
          SELECT c.id, c.input, c.expected FROM canaries c
          WHERE c.task = 'image'
            AND c.input->>'model' = ${model}
            AND ${
              which === "confirmed"
                ? sql`c.expected IS NOT NULL`
                : sql`c.expected IS NULL AND EXISTS (
                    SELECT 1 FROM jobs d WHERE d.canary_id = c.id AND d.status IN ('queued', 'leased', 'done')
                  )`
            }
            AND NOT EXISTS (
              SELECT 1 FROM jobs j
              WHERE j.canary_id = c.id AND (j.completed_by = ${nodeId} OR j.allowed_nodes @> ${nodeJson(nodeId)}::jsonb)
            )
          ORDER BY EXISTS (SELECT 1 FROM jobs d WHERE d.canary_id = c.id AND d.status = 'done') DESC, c.created_at
          LIMIT 20
        `
        return yield* decodeCanaries(rows)
      })

      // Pick the canary to give a node. A node on probation or in quarantine
      // gets one with a known answer first, so it hears back at once. An
      // active node is checked on its real work: images first, and an image
      // canary that another node has made is preferred, so that the two can
      // agree on its answer.
      const chooseCanary = Effect.fnUntraced(function* (
        nodeId: NodeId,
        capabilities: Capabilities,
        standing: NodeStanding,
        waiting: boolean
      ) {
        const imageSettings = yield* ImageSettings
        const imageModel = (capabilities.models ?? []).find((model) => model.task === "image")
        const offersImages = capabilities.tasks.includes("image") && imageModel !== undefined
        const sizes = imageSettings.sizes.filter(
          (size) =>
            imageModel?.sizes === undefined ||
            imageModel.sizes.some((offered) => offered.width === size.width && offered.height === size.height)
        )
        const fits = (input: JobInput) =>
          input.task !== "image" || sizes.some((size) => size.width === input.width && size.height === input.height)

        const existingImage = (which: "confirmed" | "building") =>
          offersImages
            ? imageCanaries(nodeId, imageModel.name, which).pipe(
                Effect.map((rows) =>
                  Option.fromUndefinedOr(rows.find((row) => fits(row.input))).pipe(
                    Option.map((row): CanaryChoice => ({
                      id: Option.some(row.id),
                      input: row.input,
                      expected: Option.none()
                    }))
                  )
                ),
                Effect.orDie
              )
            : Effect.succeed(Option.none<CanaryChoice>())

        const newImage = Effect.gen(function* () {
          const size = sizes[0]
          if (!offersImages || size === undefined || waiting) {
            return Option.none<CanaryChoice>()
          }
          const prompt = canaryPrompts[yield* randomBelow(canaryPrompts.length)]!
          const input: ImageInput = {
            task: "image",
            prompt,
            width: size.width,
            height: size.height,
            seed: yield* randomBelow(2 ** 32),
            model: imageModel.name,
            steps: canarySteps
          }
          return Option.some<CanaryChoice>({ id: Option.none(), input, expected: Option.none() })
        })

        const newSearch = Effect.gen(function* () {
          const engine = (capabilities.models ?? []).find((model) => model.task === "search")
          if (!capabilities.tasks.includes("search") || engine === undefined) {
            return Option.none<CanaryChoice>()
          }
          const { host, query } = canarySearches[yield* randomBelow(canarySearches.length)]!
          return Option.some<CanaryChoice>({
            id: Option.none(),
            input: { task: "search", query, limit: SearchDefaultLimit, engine: engine.name },
            expected: Option.some({ task: "search", host })
          })
        })

        // The answer to an echo canary is its own text.
        const newEcho = Effect.gen(function* () {
          if (!capabilities.tasks.includes("echo")) {
            return Option.none<CanaryChoice>()
          }
          const text = Base64Url.encode(yield* random.randomBytes(18))
          return Option.some<CanaryChoice>({
            id: Option.none(),
            input: { task: "echo", text },
            expected: Option.some({ task: "echo", text })
          })
        })

        // Training takes an hour, so nodes are never checked with it.
        const candidates: Record<TaskKind, ReadonlyArray<Effect.Effect<Option.Option<CanaryChoice>>>> = {
          image: [existingImage("building"), existingImage("confirmed"), newImage],
          search: [newSearch],
          echo: [newEcho],
          train: []
        }
        let order: ReadonlyArray<Effect.Effect<Option.Option<CanaryChoice>>>
        if (standing === "active") {
          // Each task in turn: the one this node was checked on longest ago
          // goes first.
          const last = yield* sql<{ task: TaskKind; at: Date }>`
            SELECT task, max(created_at) AS at FROM jobs
            WHERE purpose = 'canary' AND allowed_nodes @> ${nodeJson(nodeId)}::jsonb
            GROUP BY task
          `
          const lastAt = (task: TaskKind) => last.find((row) => row.task === task)?.at.getTime() ?? 0
          const tasks = (["image", "search", "echo"] as const)
            .filter((task) => capabilities.tasks.includes(task))
            .sort((a, b) => lastAt(a) - lastAt(b))
          order = tasks.flatMap((task) => candidates[task])
        } else {
          // A node waiting to be trusted gets a canary whose answer is known,
          // so it hears back at once.
          order = [existingImage("confirmed"), newEcho, newSearch, existingImage("building"), newImage]
        }
        for (const candidate of order) {
          const choice = yield* candidate
          if (Option.isSome(choice)) {
            return choice
          }
        }
        return Option.none<CanaryChoice>()
      })

      const prepareCanary = Effect.fn("Verification.prepareCanary")(function* (
        nodeId: NodeId,
        capabilities: Capabilities
      ) {
        const settings = yield* VerificationSettings
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // Two polls from the same node at once must not both make one.
            const nodes = yield* sql<{ standing: NodeStanding; last_canary_at: Date | null }>`
                SELECT standing, last_canary_at FROM nodes WHERE id = ${nodeId} FOR UPDATE
              `
            const node = nodes[0]
            if (node === undefined || node.standing === "banned") {
              return
            }
            const now = yield* DateTime.now
            if (
              node.standing === "active" &&
              node.last_canary_at !== null &&
              node.last_canary_at.getTime() > DateTime.toEpochMillis(now) - Duration.toMillis(settings.canaryEvery)
            ) {
              return
            }
            // One canary at a time.
            const unfinished = yield* sql`
                SELECT 1 FROM jobs
                WHERE purpose = 'canary' AND status IN ('queued', 'leased') AND allowed_nodes @> ${nodeJson(nodeId)}::jsonb
                LIMIT 1
              `
            if (unfinished.length > 0) {
              return
            }
            // A node whose image canary waits for another node to agree may
            // still help settle someone else's, but gets no new one of its
            // own, so it cannot pile up canaries that nobody judges.
            const waiting = yield* sql`
                SELECT 1 FROM jobs
                WHERE purpose = 'canary' AND status = 'done' AND verification = 'pending' AND completed_by = ${nodeId}
                LIMIT 1
              `
            const choice = yield* chooseCanary(nodeId, capabilities, node.standing, waiting.length > 0)
            if (Option.isNone(choice)) {
              return
            }
            const { expected, input } = choice.value
            let canaryId: string
            if (Option.isSome(choice.value.id)) {
              canaryId = choice.value.id.value
            } else {
              canaryId = yield* random.uuidV4()
              yield* sql`
                  INSERT INTO canaries (id, task, input, expected, created_at, confirmed_at)
                  VALUES (
                    ${canaryId}, ${input.task}, ${JSON.stringify(input)}::jsonb,
                    ${Option.isSome(expected) ? JSON.stringify(expected.value) : null}::jsonb,
                    ${DateTime.toDate(now)}, ${Option.isSome(expected) ? DateTime.toDate(now) : null}
                  )
                `
            }
            yield* queueCheckJob({
              purpose: "canary",
              input,
              canaryId,
              allowedNodes: [nodeId],
              excludedNodes: null
            })
            yield* sql`UPDATE nodes SET last_canary_at = ${DateTime.toDate(now)} WHERE id = ${nodeId}`
          })
        )
      }, Effect.orDie)

      // Done jobs, with the fingerprints they are compared by.
      const membersOf = Effect.fnUntraced(function* (rows: ReadonlyArray<MemberRow>) {
        const members: Array<Member> = []
        for (const row of rows) {
          if (row.status !== "done" || row.completed_by === null || row.fingerprint === null) continue
          members.push({ row, node: row.completed_by, fingerprint: yield* decodeFingerprint(row.fingerprint) })
        }
        return members
      })

      // The first result that another node's result agrees with: the answer
      // the network trusts, and the result that agreed with it.
      const consensusOf = (
        members: ReadonlyArray<Member>,
        tolerance: Tolerance
      ): Option.Option<{ readonly reference: Member; readonly partner: Member }> => {
        for (let i = 0; i < members.length; i++) {
          for (let j = i + 1; j < members.length; j++) {
            const reference = members[i]!
            const partner = members[j]!
            if (
              reference.node !== partner.node &&
              compare(partner.fingerprint, reference.fingerprint, tolerance).agree
            ) {
              return Option.some({ reference, partner })
            }
          }
        }
        return Option.none()
      }

      // Judge a result against the consensus. The result the consensus is
      // made of is judged against the one that agreed with it, rather than
      // against itself.
      const againstConsensus = (
        member: Member,
        consensus: { readonly reference: Member; readonly partner: Member },
        tolerance: Tolerance
      ) =>
        compare(
          member.fingerprint,
          member.row.id === consensus.reference.row.id
            ? consensus.partner.fingerprint
            : consensus.reference.fingerprint,
          tolerance
        )

      // Record the verdict on one node's result. A failed check slashes the
      // node, refunds the payer and quarantines the node, or bans it when it
      // has failed before. Passing a canary lets a node on probation or in
      // quarantine take client jobs.
      const recordVerdict = Effect.fnUntraced(function* (
        member: Member,
        kind: CheckKind,
        outcome: CheckOutcome,
        detail: string
      ) {
        const settings = yield* VerificationSettings
        const nodes = yield* sql<{ standing: NodeStanding; strikes: number }>`
          SELECT standing, strikes FROM nodes WHERE id = ${member.node} FOR UPDATE
        `
        let standing = nodes[0]?.standing ?? "probation"
        let strikes = nodes[0]?.strikes ?? 0
        let slashed = 0
        if (outcome === "failed") {
          slashed = settings.slashCredits
          const nodeAccount = yield* accounts.ofNode(member.node)
          // The slash comes first: the ledger only refunds a job its node was
          // paid for once the node has been slashed for it.
          yield* ledger.append({ accountId: nodeAccount, kind: "slash", amount: -slashed, jobId: member.row.id })
          yield* ledger.append({
            accountId: member.row.account_id as AccountId,
            kind: "refund",
            amount: member.row.price,
            jobId: member.row.id
          })
          strikes += 1
          standing = strikes >= settings.strikesToBan ? "banned" : "quarantined"
          // Jobs the node holds now go to other nodes. In quarantine it may
          // still finish a canary it holds.
          yield* sql`
            UPDATE jobs
            SET status = 'queued', leased_by = NULL, lease_token = NULL, leased_at = NULL, lease_expires_at = NULL
            WHERE status = 'leased' AND leased_by = ${member.node}
              AND ${standing === "banned" ? sql`TRUE` : sql`purpose <> 'canary'`}
          `
        } else if (outcome === "passed" && kind === "canary" && standing !== "active" && standing !== "banned") {
          standing = "active"
        }
        const now = DateTime.toDate(yield* DateTime.now)
        yield* sql`UPDATE nodes SET standing = ${standing}, strikes = ${strikes} WHERE id = ${member.node}`
        yield* sql`
          INSERT INTO checks (job_id, node_id, task, kind, outcome, detail, slashed, standing, created_at)
          VALUES (${member.row.id}, ${member.node}, ${member.row.task}, ${kind}, ${outcome}, ${detail}, ${slashed}, ${standing}, ${now})
        `
        yield* sql`UPDATE jobs SET verification = ${outcome} WHERE id = ${member.row.id}`
        if (outcome === "failed") {
          yield* Effect.logInfo(
            `node ${member.node} failed a ${kind} check of job ${member.row.id} and is now ${standing}: ${detail}`
          )
        } else if (outcome === "disputed") {
          yield* Effect.logInfo(
            `a ${kind} check of job ${member.row.id} by node ${member.node} was disputed: ${detail}`
          )
        }
      })

      // Judge the results of a canary. Its answer is known from the start, or
      // learned once two nodes agree on it.
      const judgeCanary = Effect.fnUntraced(function* (canaryId: string) {
        const settings = yield* VerificationSettings
        const canaries = yield* sql<{ expected: unknown }>`
          SELECT expected FROM canaries WHERE id = ${canaryId} FOR UPDATE
        `
        if (canaries[0] === undefined) return
        const members = yield* membersOf(
          yield* decodeMembers(
            yield* sql`SELECT * FROM jobs WHERE canary_id = ${canaryId} AND status = 'done' ORDER BY completed_at, id`
          )
        )
        let expected: Expected
        // The result the answer was taken from, and the one that agreed.
        let agreed: { readonly reference: Member; readonly partner: Member } | undefined
        if (canaries[0].expected !== null) {
          expected = yield* decodeExpected(canaries[0].expected)
        } else {
          const consensus = consensusOf(members, settings)
          if (Option.isNone(consensus)) return
          agreed = consensus.value
          expected = agreed.reference.fingerprint
          yield* sql`
            UPDATE canaries
            SET expected = ${JSON.stringify(expected)}::jsonb, confirmed_at = ${DateTime.toDate(yield* DateTime.now)}
            WHERE id = ${canaryId}
          `
        }
        for (const member of members) {
          if (member.row.verification !== "pending") continue
          const { agree, conclusive, detail } = judgeCanaryResult(
            member.fingerprint,
            member.row.id === agreed?.reference.row.id ? agreed.partner.fingerprint : expected,
            settings
          )
          yield* recordVerdict(member, "canary", conclusive ? (agree ? "passed" : "failed") : "disputed", detail)
        }
      })

      // What a re-run asks for: the same job, made the way the first node made
      // it, so the two can be compared.
      const rerunInput = (row: MemberRow): JobInput => {
        if (row.input.task === "image" && row.output?.task === "image") {
          return { ...row.input, model: row.output.model, steps: row.output.steps }
        }
        if (row.input.task === "search" && row.output?.task === "search") {
          return { ...row.input, engine: row.output.engine }
        }
        return row.input
      }

      // Send the job to one more node, which none of the nodes that ran it
      // already may take.
      const spawnRerun = Effect.fnUntraced(function* (subject: MemberRow, excluded: ReadonlyArray<NodeId>) {
        // A job that named its nodes is only re-run on those, so its prompt
        // goes nowhere new.
        if (subject.allowed_nodes !== null && subject.allowed_nodes.every((node) => excluded.includes(node))) {
          return false
        }
        yield* queueCheckJob({
          purpose: "rerun",
          input: rerunInput(subject),
          rerunOf: subject.id,
          allowedNodes: subject.allowed_nodes,
          excludedNodes: excluded
        })
        return true
      })

      // Judge a client job and its re-runs. Once two nodes agree, every result
      // is judged against theirs. While none do, another node is asked, up to
      // the limit, and then the job is disputed and nobody is blamed.
      const judgeReruns = Effect.fnUntraced(function* (subjectId: JobId) {
        const settings = yield* VerificationSettings
        const subjects = yield* sql`SELECT * FROM jobs WHERE id = ${subjectId} FOR UPDATE`
        const subject = (yield* decodeMembers(subjects))[0]
        if (subject === undefined || subject.verification !== "pending") return
        const reruns = yield* decodeMembers(
          yield* sql`SELECT * FROM jobs WHERE rerun_of = ${subjectId} ORDER BY created_at, id`
        )
        if (reruns.some((rerun) => rerun.status === "queued" || rerun.status === "leased")) return

        const members = yield* membersOf([subject, ...reruns])
        const consensus = consensusOf(members, settings)
        if (Option.isSome(consensus)) {
          for (const member of members) {
            const { agree, detail } = againstConsensus(member, consensus.value, settings)
            yield* recordVerdict(member, "rerun", agree ? "passed" : "failed", detail)
          }
          return
        }
        if (
          reruns.length < settings.maxReruns &&
          (yield* spawnRerun(subject, [...new Set(members.map((m) => m.node))]))
        ) {
          return
        }
        if (members.length >= 2) {
          for (const member of members) {
            yield* recordVerdict(member, "rerun", "disputed", `${members.length} nodes ran the job and no two agreed`)
          }
        } else {
          // No other node delivered a result to compare with.
          yield* sql`UPDATE jobs SET verification = 'unchecked' WHERE id = ${subjectId}`
        }
      })

      // Maybe pick a client job for a re-run.
      const maybeRerun = Effect.fnUntraced(function* (job: MemberRow) {
        const settings = yield* VerificationSettings
        if (settings.rerunPercent <= 0 || job.completed_by === null) return
        // A LoRA is checked by its file and its score, not by training it
        // again, and an image rendered with one is private to its owner's
        // LoRA, which no other node may be handed just to check.
        if (job.input.task === "train" || (job.input.task === "image" && job.input.lora !== undefined)) return
        if (settings.rerunPercent < 100 && (yield* randomBelow(100)) >= settings.rerunPercent) return
        if (yield* spawnRerun(job, [job.completed_by])) {
          yield* sql`UPDATE jobs SET verification = 'pending' WHERE id = ${job.id}`
        }
      })

      const judge = Effect.fn("Verification.judge")(function* (jobId: JobId) {
        const rows = yield* decodeMembers(yield* sql`SELECT * FROM jobs WHERE id = ${jobId}`)
        const job = rows[0]
        if (job === undefined || job.status !== "done") return
        switch (job.purpose) {
          case "client":
            return yield* maybeRerun(job)
          case "canary":
            return job.canary_id === null ? undefined : yield* judgeCanary(job.canary_id)
          case "rerun":
            return job.rerun_of === null ? undefined : yield* judgeReruns(job.rerun_of)
        }
      }, Effect.orDie)

      const sweep = Effect.gen(function* () {
        const stalled = yield* sql<{ id: JobId }>`
          SELECT j.id FROM jobs j
          WHERE j.purpose = 'client' AND j.verification = 'pending'
            AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.rerun_of = j.id AND r.status IN ('queued', 'leased'))
          ORDER BY j.completed_at
          LIMIT 100
        `
        for (const { id } of stalled) {
          yield* sql.withTransaction(judgeReruns(id))
        }
        return stalled.length
      }).pipe(Effect.orDie, Effect.withSpan("Verification.sweep"))

      const checks = Effect.fn("Verification.checks")(function* (nodeId: Option.Option<NodeId>) {
        const rows = yield* sql`
          SELECT id::text AS id, job_id, node_id, task, kind, outcome, detail, slashed, standing, created_at
          FROM checks
          ${Option.isSome(nodeId) ? sql`WHERE node_id = ${nodeId.value}` : sql``}
          ORDER BY checks.id DESC
          LIMIT 100
        `
        return (yield* decodeChecks(rows)).map((row): Check => ({
          id: row.id,
          jobId: row.job_id,
          nodeId: row.node_id,
          task: row.task,
          kind: row.kind,
          outcome: row.outcome,
          detail: row.detail,
          slashed: row.slashed,
          standing: row.standing,
          createdAt: row.created_at
        }))
      }, Effect.orDie)

      const node = Effect.fn("Verification.node")(function* (nodeId: NodeId) {
        const rows = yield* sql`
          SELECT n.id, n.standing, n.strikes, n.capabilities, n.first_seen_at, n.last_seen_at,
            (SELECT count(*)::int FROM checks c WHERE c.node_id = n.id AND c.outcome = 'passed') AS passed,
            (SELECT count(*)::int FROM checks c WHERE c.node_id = n.id AND c.outcome = 'failed') AS failed,
            (SELECT count(*)::int FROM checks c WHERE c.node_id = n.id AND c.outcome = 'disputed') AS disputed,
            (SELECT count(*)::int FROM jobs j WHERE j.completed_by = n.id AND j.status = 'done') AS jobs_done,
            (SELECT COALESCE(SUM(e.amount), 0)::text FROM ledger_entries e
              JOIN accounts a ON a.id = e.account_id WHERE a.node_id = n.id) AS balance
          FROM nodes n
          WHERE n.id = ${nodeId}
        `.pipe(Effect.orDie)
        if (rows[0] === undefined) {
          return yield* new NodeNotFound({ nodeId })
        }
        const row = yield* decodeNodeReport(rows[0]).pipe(Effect.orDie)
        return {
          nodeId: row.id,
          standing: row.standing,
          strikes: row.strikes,
          passed: row.passed,
          failed: row.failed,
          disputed: row.disputed,
          jobsDone: row.jobs_done,
          balance: row.balance,
          tasks: row.capabilities.tasks.filter(isTaskKind),
          device: row.capabilities.device ?? null,
          firstSeenAt: row.first_seen_at,
          lastSeenAt: row.last_seen_at
        }
      })

      return Verification.of({ standing, prepareCanary, judge, sweep, checks, node })
    })
  )
}
