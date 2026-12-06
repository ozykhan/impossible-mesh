import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Authorization } from "./Auth.ts"
import { Balance, Credits, LedgerEntries } from "./Credits.ts"
import { AccountId } from "./Ids.ts"

export const NewAccount = Schema.Struct({
  accountId: AccountId,
  // Shown once. The coordinator only keeps a hash of it.
  apiKey: Schema.String,
  // The starter credits the account begins with.
  balance: Credits
})
export type NewAccount = typeof NewAccount.Type

// Too many accounts were made recently, from this address or in total. New
// accounts come with free credits, so sign-ups are rationed.
export class SignUpLimited extends Schema.TaggedError<SignUpLimited>()(
  "SignUpLimited",
  { message: Schema.String, retryAfterSeconds: Schema.Int },
  { httpApiStatus: 429 }
) {}

export class AccountsApi extends HttpApiGroup.make("accounts")
  // Reading an account takes its API key.
  .add(
    HttpApiEndpoint.get("balance", "/me", { success: Balance }),
    HttpApiEndpoint.get("entries", "/me/entries", { success: LedgerEntries })
  )
  .middleware(Authorization)
  // Signing up is open to anyone. Endpoints added after `middleware` do not
  // get it.
  .add(HttpApiEndpoint.post("create", "/", { success: NewAccount, error: SignUpLimited }))
  .prefix("/accounts") {}
