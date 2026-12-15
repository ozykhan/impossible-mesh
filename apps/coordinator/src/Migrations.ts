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
  }),

  "0004_verification": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    // Where each node stands, and how many checks it has failed. Every node
    // starts on probation, the ones seen before this migration too.
    yield* sql`
      ALTER TABLE nodes
        ADD COLUMN standing text NOT NULL DEFAULT 'probation'
          CHECK (standing IN ('probation', 'active', 'quarantined', 'banned')),
        ADD COLUMN strikes integer NOT NULL DEFAULT 0,
        ADD COLUMN last_canary_at timestamptz
    `

    // Canaries: jobs with a known answer. An echo canary knows its answer from
    // the start. An image canary learns it when two nodes make the same image
    // from it.
    yield* sql`
      CREATE TABLE canaries (
        id uuid PRIMARY KEY,
        task text NOT NULL,
        input jsonb NOT NULL,
        expected jsonb,
        created_at timestamptz NOT NULL,
        confirmed_at timestamptz
      )
    `
    yield* sql`CREATE INDEX canaries_unconfirmed ON canaries (task, created_at) WHERE expected IS NULL`

    // Who a job is for: a client, or the network checking a node. The network
    // pays for checks from the treasury.
    yield* sql`
      ALTER TABLE jobs
        ADD COLUMN purpose text NOT NULL DEFAULT 'client' CHECK (purpose IN ('client', 'canary', 'rerun')),
        ADD COLUMN canary_id uuid REFERENCES canaries (id),
        ADD COLUMN rerun_of uuid REFERENCES jobs (id),
        ADD COLUMN excluded_nodes jsonb,
        ADD COLUMN fingerprint jsonb,
        ADD COLUMN verification text NOT NULL DEFAULT 'unchecked'
          CHECK (verification IN ('unchecked', 'pending', 'passed', 'failed', 'disputed')),
        ADD CHECK ((purpose = 'canary') = (canary_id IS NOT NULL)),
        ADD CHECK ((purpose = 'rerun') = (rerun_of IS NOT NULL))
    `
    yield* sql`CREATE INDEX jobs_canary ON jobs (canary_id) WHERE canary_id IS NOT NULL`
    yield* sql`CREATE INDEX jobs_rerun_of ON jobs (rerun_of) WHERE rerun_of IS NOT NULL`
    yield* sql`CREATE INDEX jobs_verification_pending ON jobs (purpose) WHERE verification = 'pending'`

    // Every judged result. A job is judged once.
    yield* sql`
      CREATE TABLE checks (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        job_id uuid NOT NULL UNIQUE REFERENCES jobs (id),
        node_id text NOT NULL REFERENCES nodes (id),
        task text NOT NULL,
        kind text NOT NULL CHECK (kind IN ('canary', 'rerun')),
        outcome text NOT NULL CHECK (outcome IN ('passed', 'failed', 'disputed')),
        detail text NOT NULL,
        slashed integer NOT NULL CHECK (slashed >= 0),
        standing text NOT NULL,
        created_at timestamptz NOT NULL
      )
    `
    yield* sql`CREATE INDEX checks_node ON checks (node_id, id)`

    // A job whose result fails a check is refunded after its node was paid,
    // so a job may now have both an earn and a refund. That is only allowed
    // when the node was slashed for the job first. A job that was refunded
    // because it failed can still never be paid.
    yield* sql`DROP INDEX ledger_entries_job_outcome`
    yield* sql`
      CREATE FUNCTION ledger_entries_one_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.kind = 'earn' AND EXISTS (
          SELECT 1 FROM ledger_entries WHERE job_id = NEW.job_id AND kind = 'refund'
        ) THEN
          RAISE EXCEPTION 'job % was refunded, so it cannot be paid', NEW.job_id;
        END IF;
        IF NEW.kind = 'refund' AND EXISTS (
          SELECT 1 FROM ledger_entries WHERE job_id = NEW.job_id AND kind = 'earn'
        ) AND NOT EXISTS (
          SELECT 1 FROM ledger_entries WHERE job_id = NEW.job_id AND kind = 'slash'
        ) THEN
          RAISE EXCEPTION 'job % was paid, so it can only be refunded once its node is slashed', NEW.job_id;
        END IF;
        RETURN NEW;
      END
      $$
    `
    yield* sql`
      CREATE TRIGGER ledger_entries_one_outcome
      BEFORE INSERT ON ledger_entries
      FOR EACH ROW EXECUTE FUNCTION ledger_entries_one_outcome()
    `
  }),

  "0005_status_dashboard": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    // The status dashboard lists the newest jobs and counts the ones that
    // finished in the last day.
    yield* sql`CREATE INDEX jobs_created_at ON jobs (created_at, id)`
    yield* sql`CREATE INDEX jobs_completed_at ON jobs (completed_at) WHERE completed_at IS NOT NULL`
  }),

  "0006_client_accounts": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    // A client is an app that submits jobs for its own users, such as
    // dream-study's Darkroom. The operator sets clients up in the
    // coordinator's settings, by name, instead of signing up for them.
    yield* sql`ALTER TABLE accounts DROP CONSTRAINT accounts_kind_check`
    yield* sql`
      ALTER TABLE accounts
        ADD CONSTRAINT accounts_kind_check CHECK (kind IN ('user', 'node', 'treasury', 'client')),
        ADD COLUMN name text UNIQUE,
        ADD CONSTRAINT accounts_client_name CHECK ((kind = 'client') = (name IS NOT NULL))
    `

    // Credits the operator gives a client. Like starter credits, they are
    // new credits, not taken from any other account.
    yield* sql`ALTER TABLE ledger_entries DROP CONSTRAINT ledger_entries_kind_check`
    yield* sql`
      ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_kind_check
        CHECK (kind IN ('faucet', 'grant', 'hold', 'earn', 'fee', 'refund', 'slash'))
    `
  }),

  "0007_train_lane": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    // Train jobs: how far one has got, which node had it last (that node
    // resumes from its own checkpoints without using up an attempt), when a
    // node first took it (its time limit counts from then), and a train job
    // that runs far too long fails as timed_out.
    yield* sql`ALTER TABLE jobs DROP CONSTRAINT jobs_error_code_check`
    yield* sql`
      ALTER TABLE jobs
        ADD CONSTRAINT jobs_error_code_check CHECK (
          error_code IN ('expired', 'cancelled', 'attempts_exhausted', 'model_error', 'invalid_output', 'timed_out')
        ),
        ADD COLUMN progress jsonb,
        ADD COLUMN previous_node text REFERENCES nodes (id),
        ADD COLUMN first_leased_at timestamptz
    `

    // Files of the train lane, for a coordinator that runs without a bucket.
    yield* sql`
      CREATE TABLE files (
        key text PRIMARY KEY,
        mime text NOT NULL,
        data bytea NOT NULL,
        stored_at timestamptz NOT NULL
      )
    `

    // A moodboard and its images. A train job claims it; another may claim it
    // only once that job has failed.
    yield* sql`
      CREATE TABLE moodboards (
        id uuid PRIMARY KEY,
        account_id uuid NOT NULL REFERENCES accounts (id),
        name text,
        rights text NOT NULL CHECK (rights = 'own'),
        created_at timestamptz NOT NULL,
        job_id uuid REFERENCES jobs (id),
        images_deleted_at timestamptz
      )
    `
    yield* sql`CREATE INDEX moodboards_kept ON moodboards (created_at) WHERE images_deleted_at IS NULL`
    yield* sql`
      CREATE TABLE moodboard_images (
        moodboard_id uuid NOT NULL REFERENCES moodboards (id),
        n integer NOT NULL,
        sha256 text NOT NULL,
        mime text NOT NULL,
        width integer NOT NULL,
        height integer NOT NULL,
        bytes integer NOT NULL,
        caption text,
        phash text NOT NULL,
        PRIMARY KEY (moodboard_id, n)
      )
    `

    // A LoRA a train job delivered. Its id is the job's.
    yield* sql`
      CREATE TABLE loras (
        id uuid PRIMARY KEY REFERENCES jobs (id),
        account_id uuid NOT NULL REFERENCES accounts (id),
        moodboard_id uuid NOT NULL REFERENCES moodboards (id),
        trigger text NOT NULL UNIQUE,
        base_model text NOT NULL,
        sha256 text NOT NULL,
        bytes integer NOT NULL,
        rank integer NOT NULL,
        steps integer NOT NULL,
        images integer NOT NULL,
        rights text NOT NULL,
        score jsonb,
        nearest_board_bits integer,
        verdict text NOT NULL CHECK (verdict IN ('passed', 'low', 'unscored')),
        verdict_detail text NOT NULL,
        renders jsonb NOT NULL,
        created_at timestamptz NOT NULL,
        deleted_at timestamptz
      )
    `
    yield* sql`CREATE INDEX loras_account ON loras (account_id, created_at)`

    // LoRA uploads under way. Once their job ends, the slices a coordinator
    // without a bucket kept are deleted, and so is the file of a job that
    // failed.
    yield* sql`
      CREATE TABLE uploads (
        job_id uuid PRIMARY KEY REFERENCES jobs (id),
        bytes integer NOT NULL,
        created_at timestamptz NOT NULL
      )
    `
  })
})
