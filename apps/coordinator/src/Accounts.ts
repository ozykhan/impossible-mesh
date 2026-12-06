import { type AccountId, type NewAccount, type NodeApiKey, type NodeId, SignUpLimited } from "@impossible-mesh/protocol"
import { Context, DateTime, Duration, Effect, Layer, Option, Result } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import { IpNetwork, NetAddress } from "effect/net"
import { SqlClient } from "effect/sql"
import { Ledger } from "./Ledger.ts"
import { type ClientAccount, ClientAccounts, LedgerSettings } from "./Settings.ts"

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

// What setting up the client accounts did, for the start log.
export interface ProvisionedClients {
  readonly clients: ReadonlyArray<{
    readonly name: string
    readonly accountId: AccountId
    // Granted now, to make up the total in the settings.
    readonly added: number
    // Granted over the account's life, this time included.
    readonly granted: number
    readonly balance: number
  }>
  // Clients that are no longer in the settings, whose keys stopped working.
  readonly revoked: ReadonlyArray<string>
}

// Accounts and their API keys.
//
// There are four kinds of account. People sign up for one and get starter
// credits. Every node has one that its earnings go to, made the first time it
// is needed. A client is an app the operator sets up in the coordinator's
// settings, with credits the operator grants it. And the treasury keeps the
// network's fees.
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
    // Make the client accounts match the settings: each listed client has an
    // account that its key opens and has been granted its credits, and the
    // key of a client no longer listed stops working.
    provisionClients(clients: ReadonlyArray<ClientAccount>): Effect.Effect<ProvisionedClients>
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

      const provisionClients = Effect.fn("Accounts.provisionClients")(function* (
        clients: ReadonlyArray<ClientAccount>
      ) {
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            // Two coordinators starting at once must not both grant the
            // difference.
            yield* sql`SELECT pg_advisory_xact_lock(7226002)`
            const now = DateTime.toDate(yield* DateTime.now)

            const listed = new Set(clients.map((client) => client.name))
            const existing = yield* sql<{ id: AccountId; name: string }>`
              SELECT id, name FROM accounts WHERE kind = 'client' AND api_key_hash IS NOT NULL
            `
            const revoked: Array<string> = []
            for (const account of existing) {
              if (!listed.has(account.name)) {
                yield* sql`UPDATE accounts SET api_key_hash = NULL WHERE id = ${account.id}`
                revoked.push(account.name)
              }
            }

            const provisioned: Array<ProvisionedClients["clients"][number]> = []
            for (const client of clients) {
              // A changed key replaces the old one, which stops working.
              const rows = yield* sql<{ id: AccountId }>`
                INSERT INTO accounts (id, kind, name, api_key_hash, created_at)
                VALUES (${yield* random.uuidV4()}, 'client', ${client.name}, ${client.apiKeySha256}, ${now})
                ON CONFLICT (name) DO UPDATE SET api_key_hash = EXCLUDED.api_key_hash
                RETURNING id
              `
              const accountId = rows[0]!.id
              const totals = yield* sql<{ granted: string }>`
                SELECT COALESCE(SUM(amount), 0)::text AS granted FROM ledger_entries
                WHERE account_id = ${accountId} AND kind = 'grant'
              `
              const granted = Number(totals[0]?.granted ?? 0)
              // The ledger is only ever added to, so a lower total takes
              // nothing back.
              const added = Math.max(0, client.grant - granted)
              yield* ledger.append({ accountId, kind: "grant", amount: added })
              provisioned.push({
                name: client.name,
                accountId,
                added,
                granted: granted + added,
                balance: yield* ledger.balance(accountId)
              })
            }
            return { clients: provisioned, revoked }
          })
        )
      }, Effect.orDie)

      return Accounts.of({ create, authenticate, ofNode, issueNodeApiKey, provisionClients })
    })
  )
}

// Sets up the client accounts in CLIENT_ACCOUNTS when the coordinator starts,
// before it serves anything, and says what it did.
export const ClientAccountsProvisioned = Layer.effectDiscard(
  Effect.gen(function* () {
    const accounts = yield* Accounts
    const clients = yield* ClientAccounts
    const result = yield* accounts.provisionClients(clients)
    for (const client of result.clients) {
      const wanted = clients.find((entry) => entry.name === client.name)?.grant ?? 0
      yield* Effect.logInfo(
        `client account ${client.name} (${client.accountId}): ` +
          (client.added > 0 ? `granted ${client.added} credits now, ` : "") +
          `${client.granted} granted in all, balance ${client.balance}`
      )
      if (client.granted > wanted) {
        yield* Effect.logWarning(
          `client account ${client.name} was already granted ${client.granted} credits, more than the ${wanted} in CLIENT_ACCOUNTS. The ledger never takes credits back, so nothing changed.`
        )
      }
    }
    for (const name of result.revoked) {
      yield* Effect.logWarning(`client account ${name} is no longer in CLIENT_ACCOUNTS, so its API key stopped working`)
    }
  })
)
