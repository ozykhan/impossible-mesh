import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"

export const Health = Schema.Struct({
  status: Schema.Literal("ok")
})
export type Health = typeof Health.Type

// Top level groups are added to the root of the derived client: `client.health()`.
export class SystemApi extends HttpApiGroup.make("system", { topLevel: true }).add(
  HttpApiEndpoint.get("health", "/health", {
    success: Health
  })
) {}
