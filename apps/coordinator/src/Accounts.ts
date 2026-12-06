import { type AccountId, type NewAccount, type NodeApiKey, type NodeId, SignUpLimited } from "@impossible-mesh/protocol"
import { Context, DateTime, Duration, Effect, Layer, Option, Result } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import { IpNetwork, NetAddress } from "effect/net"
import { SqlClient } from "effect/sql"
import { Ledger } from "./Ledger.ts"
import { LedgerSettings } from "./Settings.ts"

const encoder = new TextEncoder()

// What sign-ups are counted by: one IPv4 address, or one IPv6 /64, since a
// single home or server usually has a whole /64 to pick addresses from.
// Callers whose address is missing or unreadable all count as one.
export const signUpBucket = (address: Option.Option<string>): string => {
  if (Option.isNone(address)) {
    return "unknown"
  }
  const parsed = NetAddress.ipFromString(address.value.trim())
  if (Result.isFailure(parsed)) {
    return "unknown"
  }
  const ip = NetAddress.toCanonical(parsed.success)
  return NetAddress.isIpv6Address(ip) ? IpNetwork.format(IpNetwork.fromAddressUnsafe(ip, 64)) : NetAddress.formatIp(ip)
}

// Accounts and their API keys.
//
// There are three kinds of account. People sign up for one and get starter
// credits. Every node has one that its earnings go to, made the first time it
// is needed. And the treasury keeps the network's fees.
export class Accounts extends Context.Service<
  Accounts,
  {
    // Sign up. `address` is where the request came from, and is only used to
    // ration sign-ups.
    create(address: Option.Option<string>): Effect.Effect<NewAccount, SignUpLimited>
    authenticate(apiKey: string): Effect.Effect<Option.Option<AccountId>>
    // The account a node's earnings go to.
    ofNode(nodeId: NodeId): Effect.Effect<AccountId>
    // A new API key for a node's account, replacing any earlier one.
    issueNodeApiKey(nodeId: NodeId): Effect.Effect<NodeApiKey>
  }
>()("@impossible-mesh/coordinator/Accounts") {
  static readonly layer = Layer.effect(
    Accounts,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const random = yield* SecureRandom.SecureRandom
      const digest = yield* Digest.Digest
      const ledger = yield* Ledger

      const sha256 = (text: string) => digest.digestHex(Digest.sha256, encoder.encode(text))

      const newApiKey = Effect.gen(function* () {
        const apiKey = `im_${Base64Url.encode(yield* random.randomBytes(32))}`
        return { apiKey, hash: yield* sha256(apiKey) }
      })

      const create = Effect.fn("Accounts.create")(
        function* (address: Option.Option<string>) {
          const settings = yield* LedgerSettings
          const accountId = (yield* random.uuidV4()) as AccountId
          const { apiKey, hash } = yield* newApiKey
          const addressHash = yield* sha256(signUpBucket(address))
          const now = yield* DateTime.now
          const windowStart = DateTime.toDate(DateTime.subtractDuration(now, settings.signUpWindow))

          // How long until the oldest counted sign-up is old enough to stop
          // counting.
          const retryAfterSeconds = (oldest: Date | null) =>
            Math.max(
              1,
              Math.ceil(
                ((oldest?.getTime() ?? DateTime.toEpochMillis(now)) +
                  Duration.toMillis(settings.signUpWindow) -
                  DateTime.toEpochMillis(now)) /
                  1000
              )
            )

          yield* sql.withTransaction(
            Effect.gen(function* () {
              // One sign-up at a time, so that two arriving together cannot
              // both take the last place.
              yield* sql`SELECT pg_advisory_xact_lock(7226001)`
              yield* sql`DELETE FROM signups WHERE created_at <= ${windowStart}`
              const counts = yield* sql<{
                from_address: number
                in_total: number
                oldest_from_address: Date | null
                oldest: Date | null
              }>`
                SELECT
                  (count(*) FILTER (WHERE address_hash = ${addressHash}))::int AS from_address,
                  count(*)::int AS in_total,
                  min(created_at) FILTER (WHERE address_hash = ${addressHash}) AS oldest_from_address,
                  min(created_at) AS oldest
                FROM signups
              `
              const recent = counts[0]
              if (recent !== undefined && recent.from_address >= settings.signUpsPerAddress) {
                return yield* new SignUpLimited({
                  message: "Too many accounts were made from this address recently",
                  retryAfterSeconds: retryAfterSeconds(recent.oldest_from_address)
                })
              }
              if (recent !== undefined && recent.in_total >= settings.signUpsInTotal) {
                return yield* new SignUpLimited({
                  message: "The network has handed out all the starter credits it gives in a day",
                  retryAfterSeconds: retryAfterSeconds(recent.oldest)
                })
              }

              yield* sql`INSERT INTO signups (address_hash, created_at) VALUES (${addressHash}, ${DateTime.toDate(now)})`
              yield* sql`
                INSERT INTO accounts (id, kind, api_key_hash, created_at)
                VALUES (${accountId}, 'user', ${hash}, ${DateTime.toDate(now)})
              `
              yield* ledger.append({ accountId, kind: "faucet", amount: settings.starterCredits })
            })
          )
          return { accountId, apiKey, balance: settings.starterCredits }
        },
        Effect.catchTag("SqlError", Effect.die)
      )

      const authenticate = Effect.fn("Accounts.authenticate")(function* (apiKey: string) {
        const rows = yield* sql<{ id: AccountId }>`
          SELECT id FROM accounts WHERE api_key_hash = ${yield* sha256(apiKey)}
        `
        return Option.fromUndefinedOr(rows[0]?.id)
      }, Effect.orDie)

      const ofNode = Effect.fn("Accounts.ofNode")(function* (nodeId: NodeId) {
        const existing = yield* sql<{ id: AccountId }>`SELECT id FROM accounts WHERE node_id = ${nodeId}`
        if (existing[0] !== undefined) {
          return existing[0].id
        }
        const accountId = (yield* random.uuidV4()) as AccountId
        const now = yield* DateTime.now
        // Two requests can both find the node without an account. The second
        // insert then meets the first one's row, and the update, which
        // changes nothing, is there so that row's id is returned.
        const rows = yield* sql<{ id: AccountId }>`
          INSERT INTO accounts (id, kind, node_id, created_at)
          VALUES (${accountId}, 'node', ${nodeId}, ${DateTime.toDate(now)})
          ON CONFLICT (node_id) DO UPDATE SET node_id = EXCLUDED.node_id
          RETURNING id
        `
        return rows[0]?.id ?? accountId
      }, Effect.orDie)

      const issueNodeApiKey = Effect.fn("Accounts.issueNodeApiKey")(function* (nodeId: NodeId) {
        const accountId = yield* ofNode(nodeId)
        const { apiKey, hash } = yield* newApiKey
        yield* sql`UPDATE accounts SET api_key_hash = ${hash} WHERE id = ${accountId}`
        return { accountId, apiKey, balance: yield* ledger.balance(accountId) }
      }, Effect.orDie)

      return Accounts.of({ create, authenticate, ofNode, issueNodeApiKey })
    })
  )
}
