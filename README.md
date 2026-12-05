# A crude decentralized inference network

**Status: scaffold only.** The repository is a TypeScript monorepo in which a coordinator and a worker start and reach each other (see [Repository](#repository)). Nothing in the design below is built yet, and several design choices are still open (see [Open decisions](#open-decisions)).

## Goal

A small network where ordinary machines serve two kinds of jobs, **image generation** and **web search**. Contributors earn credits for the jobs their machines serve and spend those credits on the same network. That closes the loop: compute in, credits out, credits back into compute.

It's a weekend prototype. It should work end to end on two or three real machines and be honest about what's real, what's faked and what comes next.

## The loop

```
 user / app                 coordinator                     workers (nodes)
 ----------                 -----------                     ---------------
 get starter credits  --->  ledger: faucet
 submit job (+credits) -->  hold credits, queue job
                            route by capability   <---  poll for work (outbound only)
                                                  --->  lease job
                                                  <---  heartbeat while running
                                                  <---  signed result
                            verify (sometimes)
                            pay node, take fee
 result + receipt     <---  (which node, time, cost, proof)
                                                        node spends its earned
                                                        credits like any user
```

## What it sets out to do better

These are problems seen in existing decentralized inference networks, and in running one at scale.

| Problem | What this design does |
|---|---|
| Hard to try: no free credit, payment errors hidden, listed prices don't match charges | Starter credits on sign-up. Out of credits returns a clear 402 with price and balance. The model list shows the real price. |
| Opaque: you can't tell where a job ran | Every response carries a receipt: node id, hardware, timing, credits charged, credits paid to the node, and the node's signature over the output hash. |
| Bad nodes return garbage | Known-answer canary jobs, some jobs re-run on a second node, a penalty for failing, and every check visible on a dashboard. |
| Idle nodes leave | Demand first: start with a real client sending jobs. Rewards come from jobs served, not from time online. |
| Flaky connections and drifting session timers | Workers connect out to the coordinator and never accept inbound connections. Leases plus heartbeats: a job whose node goes quiet goes back in the queue. Rewards are counted per job, so a timer never decides pay. |
| Farming pools | Treat pools as a feature: many nodes can pay into one account. |

## Components

### Coordinator
- Accounts and API keys, with starter credits for new accounts.
- Job queue. A job is leased to one node at a time, with a short lease extended by heartbeats.
- **Routing by capability:** nodes report what they can run (tasks, models, device, memory, benchmarked speed) and only get jobs they can do. Faster nodes are preferred for a short window before anyone capable may take the job.
- Retry: an expired lease puts the job back in the queue. After a few failed attempts the payer is refunded.
- Settlement and verification (below).
- A small public dashboard: nodes online, tiers, jobs served, credits earned, checks passed and failed, and a live event feed.

### Worker (node)
- Has its own keypair. The public key is its identity, so a reconnect keeps its reputation and earnings.
- On start: report capabilities and run a quick benchmark.
- Loop: poll, run the job, heartbeat while running, sign the result, submit.
- Backends:
  - **image:** a small open text-to-image model running locally (SD Turbo or FLUX.2 Klein class), with a fixed seed so any job can be reproduced.
  - **search:** a web search task that returns a list of results (title, URL, snippet).
- Untrusted worker code runs in a VM.

### Credits ledger
- Append-only entries: faucet, hold, earn, fee, refund, slash. A balance is the sum of the entries.
- A user pays when submitting a job. The node gets most of the price when it delivers, and the treasury keeps a fee.
- The treasury pays for canaries and re-runs, so honest nodes earn from checks too.
- A node's account is spendable like any other account: what it earns buys inference on the network.

### Verification
- **Signatures:** every result is signed by the node over the output hash, so anyone can check a receipt against the node's public key.
- **Sanity checks:** right format, right size, not blank.
- **Canaries:** jobs with a known answer that look like normal jobs. Search canaries have a fact the results must contain. Image canaries have a fixed prompt and seed, and their reference comes either from the operator or from two independent nodes agreeing.
- **Re-runs:** a share of real jobs is re-run on a different node. Images are compared by perceptual hash and search results by URL overlap. If the two disagree, a third node breaks the tie.
- **Probation, quarantine, ban:** a new node gets only canaries until one passes. A failed check costs credits and quarantines the node, and a second failure bans it.

## Job lifecycle

`queued -> leased -> done | failed`, with `leased -> queued` when a lease expires. Verification goes `unchecked | pending -> passed | failed | disputed`.

## Demo for v0

1. Two real worker machines plus a deliberately bad worker that returns noise and fake search results.
2. A new user gets starter credits and asks for an image and a search. Each result shows which node ran it, how long it took and what it cost.
3. Kill a worker mid-job: the job finishes on the other machine.
4. The bad worker fails its canary, gets slashed and is banned, all visible on the dashboard.
5. A node spends the credits it earned on its own request.

## Out of scope for v0

- On-chain anything: tokens, payouts, staking. The ledger is a database.
- Stablecoin payouts: a later step on top of the ledger.
- A peer-to-peer coordinator, or several coordinators.
- Defence against colluding nodes, or nodes that memorise canaries.
- Privacy of prompts from the node that runs them.

## Repository

The stack is TypeScript with [Effect](https://effect.website) 4, and [Bun](https://bun.sh) for everything else: installs, the workspace, the runtime, scripts and tests.

| Path | Package | What it is |
|---|---|---|
| `apps/coordinator` | `@impossible-mesh/coordinator` | The coordinator. Serves the HTTP API. |
| `apps/worker` | `@impossible-mesh/worker` | The worker (node). Connects out to the coordinator. |
| `packages/protocol` | `@impossible-mesh/protocol` | The API contract and schemas both sides share. The coordinator serves it and the worker derives a typed client from it. |

So far the API has one endpoint, `GET /health`. The worker checks it every 10 seconds, as a stand-in for the poll loop.

### Running it

You need Bun 1.4 or newer, and nothing else. Bun runs the TypeScript sources directly, so there is no build step.

```sh
bun install
bun run coordinator   # listens on port 8787, set PORT and HOST to change it
bun run worker        # in a second terminal, set COORDINATOR_URL to point it elsewhere
```

`bun run dev:coordinator` and `bun run dev:worker` do the same and restart on file changes. The coordinator also serves its OpenAPI document at `/openapi.json`.

### Checks

```sh
bun run verify      # format check, type check and tests
bun fmt             # Bun's formatter, fixes formatting in place
bun run typecheck   # TypeScript 7 with the Effect diagnostics
bun test            # Bun's test runner
```

`bunfig.toml` holds the formatter settings and makes scripts run their tools under Bun, so Node.js does not need to be installed.

The type check runs `effect-tsgo tsc` and not the built-in `bun check`, because `bun check` ignores TypeScript plugins and would miss the Effect diagnostics, such as an effect that is never run. Linting will use `bun lint` once it reaches a stable release. It is in canary builds only as of Bun 1.4.5, and the code already passes it.

Effect 4 differs a lot from Effect 3. Its current guide ships inside the package, at `apps/coordinator/node_modules/effect/AGENTS.md` once installed.

## Open decisions

- **Image runtime:** how the TypeScript worker drives the image model, which likely needs Python.
- **Transport:** HTTP long-polling or WebSockets between workers and coordinator.
- **Storage:** SQLite or Postgres for the ledger and queue. Where images are kept.
- **Search source:** a search API, a free source, or an LLM with a search tool.
- **Image model:** SD Turbo or a FLUX.2 Klein class model, depending on what runs well on the worker machines.
- **Hosting:** where the coordinator runs (for example a small PaaS) and which machines are workers.
- **Client:** an OpenAI-compatible image endpoint so existing apps can point at the network, or a custom API only.
- **Topology:** one coordinator for v0, and what a more decentralized version would look like later.
