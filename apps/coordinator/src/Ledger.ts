import { type AccountId, JobId, LedgerEntry, LedgerEntryKind } from "@impossible-mesh/protocol"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"

// Amounts are 64-bit in the database, which the drivers hand over as text.
const EntryRow = Schema.Struct({
  id: Schema.FiniteFromString,
  kind: LedgerEntryKind,
  amount: Schema.FiniteFromString,
  job_id: Schema.NullOr(JobId),
  created_at: Schema.DateTimeUtcFromDate
})

const decodeEntryRows = Schema.decodeUnknownEffect(Schema.Array(EntryRow))

export interface NewEntry {
  readonly accountId: AccountId
  readonly kind: LedgerEntryKind
  // Positive adds to the balance, negative takes from it.
  readonly amount: number
  readonly jobId?: JobId
}

// The credits ledger: a list of entries that is only ever added to. An
// account's balance is the sum of its entries.
//
// Every method runs inside the caller's transaction when there is one, so an
// entry is written together with the change it pays for, or not at all.
export class Ledger extends Context.Service<
  Ledger,
  {
    balance(accountId: AccountId): Effect.Effect<number>
    // The account's most recent entries, newest first.
    entries(accountId: AccountId, limit: number): Effect.Effect<ReadonlyArray<LedgerEntry>>
    // Add an entry. An amount of zero changes nothing, so it adds nothing.
    append(entry: NewEntry): Effect.Effect<void>
    // Make everyone else who spends from this account wait until the
    // surrounding transaction ends. Reading a balance and then spending
    // against it is only safe while holding this.
    lock(accountId: AccountId): Effect.Effect<void>
  }
>()("@impossible-mesh/coordinator/Ledger") {
  static readonly layer = Layer.effect(
    Ledger,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      const balance = Effect.fn("Ledger.balance")(function* (accountId: AccountId) {
        const rows = yield* sql<{ balance: string }>`
          SELECT COALESCE(SUM(amount), 0)::text AS balance FROM ledger_entries WHERE account_id = ${accountId}
        `
        return Number(rows[0]?.balance ?? 0)
      }, Effect.orDie)

      const entries = Effect.fn("Ledger.entries")(function* (accountId: AccountId, limit: number) {
        const rows = yield* sql`
          SELECT id::text AS id, kind, amount::text AS amount, job_id, created_at
          FROM ledger_entries
          WHERE account_id = ${accountId}
          ORDER BY ledger_entries.id DESC
          LIMIT ${limit}
        `
        return (yield* decodeEntryRows(rows)).map((row): LedgerEntry => ({
          id: row.id,
          kind: row.kind,
          amount: row.amount,
          jobId: row.job_id,
          createdAt: row.created_at
        }))
      }, Effect.orDie)

      const append = Effect.fn("Ledger.append")(function* (entry: NewEntry) {
        if (entry.amount === 0) {
          return
        }
        const now = yield* DateTime.now
        yield* sql`
          INSERT INTO ledger_entries (account_id, kind, amount, job_id, created_at)
          VALUES (${entry.accountId}, ${entry.kind}, ${entry.amount}, ${entry.jobId ?? null}, ${DateTime.toDate(now)})
        `
      }, Effect.orDie)

      const lock = Effect.fn("Ledger.lock")(function* (accountId: AccountId) {
        yield* sql`SELECT id FROM accounts WHERE id = ${accountId} FOR UPDATE`
      }, Effect.orDie)

      return Ledger.of({ balance, entries, append, lock })
    })
  )
}
