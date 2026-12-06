import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Credits } from "./Credits.ts"
import { TaskKind } from "./Task.ts"

export const Health = Schema.Struct({
  status: Schema.Literal("ok")
})
export type Health = typeof Health.Type

// What the network charges. These are the amounts that are actually held and
// paid, not a guide.
export const Prices = Schema.Struct({
  // What a job of each kind costs the account that submits it.
  tasks: Schema.Array(Schema.Struct({ task: TaskKind, price: Credits })),
  // The share of each price the network keeps. The node gets the rest.
  feePercent: Schema.Int,
  // What a new account starts with.
  starterCredits: Credits
})
export type Prices = typeof Prices.Type

// Top level groups are added to the root of the derived client: `client.health()`.
export class SystemApi extends HttpApiGroup.make("system", { topLevel: true }).add(
  HttpApiEndpoint.get("health", "/health", {
    success: Health
  }),
  HttpApiEndpoint.get("prices", "/prices", {
    success: Prices
  })
) {}
