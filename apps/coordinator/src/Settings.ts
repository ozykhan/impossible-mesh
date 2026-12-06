import { Context, Duration } from "effect"

export interface QueueSettings {
  // How long a worker holds a job without a heartbeat before it goes back in
  // the queue.
  readonly leaseDuration: Duration.Duration
  // How many times a job may be leased before it is marked failed.
  readonly maxAttempts: number
  // The longest a poll is held open waiting for a job.
  readonly maxPollWait: Duration.Duration
  // How often a held poll looks at the queue again.
  readonly pollInterval: Duration.Duration
  // How often expired leases are swept back into the queue.
  readonly sweepInterval: Duration.Duration
  // How far a worker's clock may be from the coordinator's on a signed poll.
  readonly maxClockSkew: Duration.Duration
}

export const QueueSettings = Context.Reference<QueueSettings>("@impossible-mesh/coordinator/QueueSettings", {
  defaultValue: () => ({
    leaseDuration: Duration.seconds(30),
    maxAttempts: 3,
    maxPollWait: Duration.seconds(25),
    pollInterval: Duration.seconds(1),
    sweepInterval: Duration.seconds(5),
    maxClockSkew: Duration.minutes(1)
  })
})
