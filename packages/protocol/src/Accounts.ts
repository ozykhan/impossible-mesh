import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { AccountId } from "./Ids.ts"

export const NewAccount = Schema.Struct({
  accountId: AccountId,
  // Shown once. The coordinator only keeps a hash of it.
  apiKey: Schema.String
})
export type NewAccount = typeof NewAccount.Type

// Signing up is open to anyone.
export class AccountsApi extends HttpApiGroup.make("accounts")
  .add(HttpApiEndpoint.post("create", "/", { success: NewAccount }))
  .prefix("/accounts") {}
