import { Effect } from "effect"
import { Migrator, SqlClient } from "effect/sql"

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
  })
})
