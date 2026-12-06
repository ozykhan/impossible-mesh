import { Context, Schema } from "effect"
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"
import { AccountId } from "./Ids.ts"

// The account an API key belongs to, available to every handler behind
// `Authorization`.
export class CurrentAccount extends Context.Service<CurrentAccount, { readonly id: AccountId }>()(
  "@impossible-mesh/protocol/CurrentAccount"
) {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  { message: Schema.String },
  { httpApiStatus: 401 }
) {}

// Requires `Authorization: Bearer <api key>`.
export class Authorization extends HttpApiMiddleware.Service<
  Authorization,
  { provides: CurrentAccount; requires: never }
>()("@impossible-mesh/protocol/Authorization", {
  requiredForClient: true,
  security: { bearer: HttpApiSecurity.bearer },
  error: Unauthorized
}) {}
