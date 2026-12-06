import { Schema } from "effect"
import { AccountId, JobId } from "./Ids.ts"

// Credits are whole numbers. An amount of credits is never negative.
export const Credits = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export type Credits = typeof Credits.Type

// Why a balance changed:
//   faucet  starter credits for a new account
//   grant   credits the operator gives a client account (see CLIENT_ACCOUNTS)
//   hold    the price of a job, taken from the payer when the job is submitted
//   earn    the node's share of a job it delivered
//   fee     the network's share of a delivered job, kept by the treasury
//   refund  the price of a failed job, returned to the payer
//   slash   a penalty for a failed check (not used yet)
export const LedgerEntryKind = Schema.Literals(["faucet", "grant", "hold", "earn", "fee", "refund", "slash"])
export type LedgerEntryKind = typeof LedgerEntryKind.Type

// One line of the ledger. Entries are only ever added, never changed or
// removed, and an account's balance is the sum of its entries.
export const LedgerEntry = Schema.Struct({
  id: Schema.Int,
  kind: LedgerEntryKind,
  // Positive adds to the balance, negative takes from it.
  amount: Schema.Int,
  // The job the entry belongs to, when there is one.
  jobId: Schema.NullOr(JobId),
  createdAt: Schema.DateTimeUtc
})
export type LedgerEntry = typeof LedgerEntry.Type

export const Balance = Schema.Struct({
  accountId: AccountId,
  // What the account can spend now: the sum of its ledger entries.
  balance: Schema.Int,
  // Already taken out of `balance` for jobs that are still queued or running.
  // It goes to the node when a job is done and comes back if the job fails.
  held: Credits
})
export type Balance = typeof Balance.Type

export const LedgerEntries = Schema.Struct({
  // The account's most recent entries, newest first.
  entries: Schema.Array(LedgerEntry)
})
export type LedgerEntries = typeof LedgerEntries.Type
