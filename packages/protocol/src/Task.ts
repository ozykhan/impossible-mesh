import { Schema } from "effect"

// The kinds of work the network can do. "echo" is a stand-in until the image
// and search backends exist: it returns its text, optionally after a delay, so
// the whole job loop can be exercised without a model.
export const TaskKind = Schema.Literals(["echo"])
export type TaskKind = typeof TaskKind.Type

export const EchoInput = Schema.Struct({
  task: Schema.Literal("echo"),
  text: Schema.String.check(Schema.isMaxLength(10_000)),
  // How long the worker pretends to work, in milliseconds.
  delayMs: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300_000 })))
})

export const EchoOutput = Schema.Struct({
  task: Schema.Literal("echo"),
  text: Schema.String
})

// These become unions as more task kinds are added.
export const JobInput = EchoInput
export type JobInput = typeof JobInput.Type

export const JobOutput = EchoOutput
export type JobOutput = typeof JobOutput.Type

// What a node says it can run. Jobs are only routed to nodes that list their
// task kind.
export const Capabilities = Schema.Struct({
  tasks: Schema.Array(TaskKind)
})
export type Capabilities = typeof Capabilities.Type
