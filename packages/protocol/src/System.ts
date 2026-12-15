import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { NodeStanding } from "./Checks.ts"
import { Credits } from "./Credits.ts"
import { NodeId } from "./Ids.ts"
import { ImageSize, ModelInfo, TaskKind } from "./Task.ts"

export const Health = Schema.Struct({
  status: Schema.Literal("ok")
})
export type Health = typeof Health.Type

// What the network charges. These are the amounts that are actually held and
// paid, not a guide.
export const Prices = Schema.Struct({
  // What a job of each kind costs the account that submits it. A train job
  // costs its price for each step it trains.
  tasks: Schema.Array(Schema.Struct({ task: TaskKind, price: Credits, per: Schema.Literals(["job", "step"]) })),
  // What an image job that renders with a LoRA costs, instead of the image
  // price.
  loraImagePrice: Credits,
  // The share of each price the network keeps. The node gets the rest.
  feePercent: Schema.Int,
  // What a new account starts with.
  starterCredits: Credits
})
export type Prices = typeof Prices.Type

// A node that has been heard from recently, and what it can run.
export const NetworkNode = Schema.Struct({
  nodeId: NodeId,
  tasks: Schema.Array(TaskKind),
  models: Schema.Array(ModelInfo),
  device: Schema.NullOr(Schema.String),
  lastSeenAt: Schema.DateTimeUtc,
  // True while the node holds a job.
  busy: Schema.Boolean,
  // Only an active node gets jobs from clients. See /nodes/:id for its record.
  standing: NodeStanding
})
export type NetworkNode = typeof NetworkNode.Type

// What the network can do right now, so a client can tell before submitting
// whether any node is around to take its job.
export const NetworkStatus = Schema.Struct({
  // The nodes that polled for work or sent a heartbeat in the last minute.
  // A node that is asleep or offline is not listed.
  nodes: Schema.Array(NetworkNode),
  // How many jobs of each kind are waiting for a node.
  queued: Schema.Array(Schema.Struct({ task: TaskKind, count: Schema.Int })),
  // The image sizes the coordinator accepts.
  imageSizes: Schema.Array(ImageSize)
})
export type NetworkStatus = typeof NetworkStatus.Type

// Top level groups are added to the root of the derived client: `client.health()`.
export class SystemApi extends HttpApiGroup.make("system", { topLevel: true }).add(
  HttpApiEndpoint.get("health", "/health", {
    success: Health
  }),
  HttpApiEndpoint.get("prices", "/prices", {
    success: Prices
  }),
  HttpApiEndpoint.get("network", "/network", {
    success: NetworkStatus
  })
) {}
