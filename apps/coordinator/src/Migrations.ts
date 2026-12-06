import type { AccountId } from "@impossible-mesh/protocol"
import { Effect } from "effect"
import { Migrator, SqlClient } from "effect/sql"

// The account that collects the network's fee on every job.
export const TREASURY_ACCOUNT_ID = "00000000-0000-4000-8000-000000000000" as AccountId

// Migrations run once each, in id order, when the coordinator starts.
export const migrations = Migrator.fromRecord({
  "0001_job_loop": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    yield* sql`
      CREATE TABLE accounts (
        id uuid PRIMARY KEY,
        api_key_hash text NOT NULL UNIQUE,
        created_at timestamptz NOT NULL
      )
    `

    yield* sql`
      CREATE TABLE nodes (
        id text PRIMARY KEY,
        capabilities jsonb NOT NULL,
        first_seen_at timestamptz NOT NULL,
        last_seen_at timestamptz NOT NULL
      )
    `

    yield* sql`
      CREATE TABLE jobs (
        id uuid PRIMARY KEY,
        account_id uuid NOT NULL REFERENCES accounts (id),
        task text NOT NULL,
        input jsonb NOT NULL,
        status text NOT NULL CHECK (status IN ('queued', 'leased', 'done', 'failed')),
        attempts integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL,
        leased_by text REFERENCES nodes (id),
        lease_token text,
        leased_at timestamptz,
        lease_expires_at timestamptz,
        output jsonb,
        output_hash text,
        signature text,
        completed_by text REFERENCES nodes (id),
        completed_at timestamptz
      )
    `

    yield* sql`CREATE INDEX jobs_queued ON jobs (created_at, id) WHERE status = 'queued'`
    yield* sql`CREATE INDEX jobs_leased ON jobs (lease_expires_at) WHERE status = 'leased'`
  }),

  "0002_credits_ledger": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    // Besides the accounts people sign up for, each node gets an account for
    // what it earns, and the treasury is the account that keeps the fees.
    // Only an account with an API key can be used to submit jobs.
    yield* sql`ALTER TABLE accounts ALTER COLUMN api_key_hash DROP NOT NULL`
    yield* sql`
      ALTER TABLE accounts
        ADD COLUMN kind text NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'node', 'treasury')),
        ADD COLUMN node_id text UNIQUE,
        ADD CHECK ((kind = 'node') = (node_id IS NOT NULL))
    `
    yield* sql`INSERT INTO accounts (id, kind, created_at) VALUES (${TREASURY_ACCOUNT_ID}, 'treasury', now())`

    // The ledger. A balance is the sum of an account's entries.
    //
    // A job's entries always add up to nothing: the payer's hold is matched
    // either by the node's earnings plus the fee, or by a refund.
    yield* sql`
      CREATE TABLE ledger_entries (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        account_id uuid NOT NULL REFERENCES accounts (id),
        kind text NOT NULL CHECK (kind IN ('faucet', 'hold', 'earn', 'fee', 'refund', 'slash')),
        amount bigint NOT NULL CHECK (amount <> 0),
        job_id uuid REFERENCES jobs (id),
        created_at timestamptz NOT NULL,
        CHECK ((kind IN ('hold', 'slash')) = (amount < 0))
      )
    `
    yield* sql`CREATE INDEX ledger_entries_account ON ledger_entries (account_id, id)`
    // A job is held once, and then either paid out or refunded, never both
    // and never twice. The database refuses anything else.
    yield* sql`CREATE UNIQUE INDEX ledger_entries_job_kind ON ledger_entries (job_id, kind)`
    yield* sql`CREATE UNIQUE INDEX ledger_entries_job_outcome ON ledger_entries (job_id) WHERE kind IN ('earn', 'refund')`

    // Entries are only ever added. A mistake is corrected with a new entry.
    yield* sql`
      CREATE FUNCTION ledger_entries_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'ledger entries cannot be changed or removed';
      END
      $$
    `
    yield* sql`
      CREATE TRIGGER ledger_entries_append_only
      BEFORE UPDATE OR DELETE ON ledger_entries
      FOR EACH ROW EXECUTE FUNCTION ledger_entries_append_only()
    `

    // What was held when the job was submitted, and the network's share of it
    // once the job is done. Jobs from before the ledger were free.
    yield* sql`
      ALTER TABLE jobs
        ADD COLUMN price integer NOT NULL DEFAULT 0 CHECK (price >= 0),
        ADD COLUMN fee integer CHECK (fee >= 0 AND fee <= price)
    `

    // Recent sign-ups, kept only to ration new accounts. A row holds a hash of
    // the address and is deleted once it is older than the rationing window.
    yield* sql`
      CREATE TABLE signups (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        address_hash text NOT NULL,
        created_at timestamptz NOT NULL
      )
    `
    yield* sql`CREATE INDEX signups_created_at ON signups (created_at)`

    // Accounts made before the ledger existed get the starter credits that
    // new accounts got on the day this migration was written.
    yield* sql`
      INSERT INTO ledger_entries (account_id, kind, amount, created_at)
      SELECT id, 'faucet', 1000, now() FROM accounts WHERE kind = 'user'
    `
  }),

  "0003_images_and_job_options": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    // Options a client can set when submitting, and why a job failed.
    yield* sql`
      ALTER TABLE jobs
        ADD COLUMN expires_at timestamptz,
        ADD COLUMN allowed_nodes jsonb,
        ADD COLUMN client_ref text,
        ADD COLUMN error_code text CHECK (
          error_code IN ('expired', 'cancelled', 'attempts_exhausted', 'model_error', 'invalid_output')
        ),
        ADD COLUMN error_message text,
        ADD COLUMN completed_device text
    `
    // Jobs that failed before failures had a reason ran out of attempts.
    yield* sql`
      UPDATE jobs SET error_code = 'attempts_exhausted', error_message = 'Every node that took the job stopped answering'
      WHERE status = 'failed'
    `
    // A failed job always says why, and only a failed job has a reason.
    yield* sql`ALTER TABLE jobs ADD CHECK ((status = 'failed') = (error_code IS NOT NULL))`
    // One job per reference and account, so a retried submit finds the first.
    yield* sql`CREATE UNIQUE INDEX jobs_client_ref ON jobs (account_id, client_ref) WHERE client_ref IS NOT NULL`
    yield* sql`CREATE INDEX jobs_expiring ON jobs (expires_at) WHERE status = 'queued' AND expires_at IS NOT NULL`

    // The image of each finished image job. Its bytes are kept in the bucket
    // and deleted a while after the job is done. The row stays, to say what
    // the image was.
    yield* sql`
      CREATE TABLE images (
        job_id uuid PRIMARY KEY REFERENCES jobs (id),
        sha256 text NOT NULL,
        mime text NOT NULL,
        width integer NOT NULL,
        height integer NOT NULL,
        bytes integer NOT NULL,
        stored_at timestamptz NOT NULL,
        deleted_at timestamptz
      )
    `
    yield* sql`CREATE INDEX images_kept ON images (stored_at) WHERE deleted_at IS NULL`

    // Image bytes, for a coordinator that runs without a bucket.
    yield* sql`
      CREATE TABLE image_blobs (
        job_id uuid PRIMARY KEY REFERENCES jobs (id),
        data bytea NOT NULL
      )
    `
  })
})
