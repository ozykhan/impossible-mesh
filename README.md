# A crude decentralized inference network

**Status: the job loop and the credits ledger work, with a stand-in task.** A new account gets starter credits. Submitting a job holds its price, a worker leases the job, heartbeats while it runs and returns a signed result, and is paid for it. The result comes back with a receipt that says which node ran it and where the credits went. A job whose worker goes quiet moves to another worker, and a job that fails is refunded (see [Repository](#repository)). The real image and search backends, verification and the dashboard are not built yet. Some design choices are still open (see [Open decisions](#open-decisions)).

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
| `packages/protocol` | `@impossible-mesh/protocol` | The API contract, schemas and signing rules both sides share. The coordinator serves it and the worker derives a typed client from it. |

### What is built

The job loop and the credits ledger, end to end, with an `echo` task standing in for the image and search backends:

| Endpoint | Who calls it | What it does |
|---|---|---|
| `POST /accounts` | anyone | Sign up. Returns an account id, an API key, shown once, and the starter credits. |
| `GET /accounts/me` | a client, with its API key | The account's balance, and how much of it is held for jobs still in flight. |
| `GET /accounts/me/entries` | a client, with its API key | The account's last 100 ledger entries. |
| `GET /prices` | anyone | What each kind of job costs, the network's fee and the starter credits. |
| `POST /jobs` | a client, with its API key | Submit a job. Holds its price, or answers 402 if the account cannot afford it. |
| `GET /jobs/:id` | a client, with its API key | Read a job: its status, its output, and a receipt with the node that ran it and what it cost. |
| `POST /workers/poll` | a worker | Ask for a job. The coordinator holds the request open for up to 25 seconds until one turns up. |
| `POST /workers/heartbeat` | a worker | Keep the lease on a job while it runs. |
| `POST /workers/result` | a worker | Hand in the output, signed. The worker is paid here. |
| `POST /workers/api-key` | a worker | Get an API key to the account the worker's earnings go to. |
| `GET /health` | anyone | Liveness check. |

- **Only clients need an API key.** Submitting a job, reading it back and reading the account take `Authorization: Bearer <api key>`, and an account only sees its own jobs and its own ledger. Everything a worker calls is open.
- **Anyone can join as a worker.** A worker makes its own Ed25519 keypair on first start and keeps it in `~/.impossible-mesh/worker-key`. The public key is its node id. It signs each poll and each result with that key, so nobody else can act as that node.
- **Workers pull, the coordinator never pushes.** A job only goes to a worker that is asking for one at that moment. A machine that is asleep or offline is not asking, so it gets nothing.
- **Leases and heartbeats.** A leased job belongs to one worker for 30 seconds, and the worker heartbeats every 10 seconds to keep it. If the heartbeats stop, the lease runs out and the job goes back in the queue. After 3 attempts it is marked failed and its price goes back to the payer.
- **Receipts.** A finished job carries the node id, when it started and finished, the hash of the output and the node's signature over it, so anyone can check the result against the node's public key. It also says what the job cost and how that was split: `charged` = `paidToNode` + `fee`.

### Credits

Credits are whole numbers. With the default settings a new account starts with 1000, an `echo` job costs 10, and the network keeps 10% of each price.

- **The ledger is a list of entries that is only ever added to.** An account's balance is the sum of its entries. The database refuses to change or delete an entry.

  | Entry | Amount | When |
  |---|---|---|
  | `faucet` | + | Starter credits for a new account. |
  | `hold` | − | The price of a job, taken from the payer when the job is submitted. |
  | `earn` | + | The node's share, when it delivers the job. |
  | `fee` | + | The network's share of a delivered job, kept by the treasury account. |
  | `refund` | + | The price of a job that failed, returned to the payer. |
  | `slash` | − | A penalty for a failed check. Not used until verification is built. |

- **A job's entries always add up to zero.** The payer's `hold` is matched either by the node's `earn` plus the `fee`, or by a `refund`. Each of those is written in the same transaction as the job's change of status, and the database allows one outcome per job, so credits are neither lost nor paid twice. A job that goes back in the queue stays held.
- **Out of credits is a clear answer.** `POST /jobs` answers `402` with the job's price and the account's balance. Nothing is queued and nothing is charged.
- **A node's earnings are spendable.** Each node has its own account, made the first time it earns. `bun run worker api-key` asks the coordinator for an API key to it, signed with the node's key, and that key submits jobs like any other. Node accounts get no starter credits.
- **Sign-ups are rationed, because each one gives away credits.** One address (an IPv4 address or an IPv6 /64) can make 5 accounts a day, and everyone together 100. Past that, `POST /accounts` answers `429` with the seconds to wait. The coordinator keeps a hash of each address for a day to count this, and nothing longer.

Not built yet: several nodes paying into one account, the node's hardware on the receipt, and the treasury paying for canaries and re-runs.

### Running it

You need Bun 1.4 or newer, and nothing else. Bun runs the TypeScript sources directly, so there is no build step.

```sh
bun install
bun run coordinator   # listens on port 8787
bun run worker        # in a second terminal, or on another machine
```

`bun run dev:coordinator` and `bun run dev:worker` do the same and restart on file changes. The coordinator also serves its OpenAPI document at `/openapi.json`.

Then sign up and run a job:

```sh
curl -X POST localhost:8787/accounts
# {"accountId":"...","apiKey":"im_...","balance":1000}

curl -X POST localhost:8787/jobs \
  -H "authorization: Bearer im_..." -H "content-type: application/json" \
  -d '{"task":"echo","text":"hello","delayMs":5000}'
# {"id":"...","status":"queued","price":10,...}

curl localhost:8787/jobs/<id> -H "authorization: Bearer im_..."
# {"status":"done","output":{"task":"echo","text":"hello"},
#  "receipt":{"nodeId":"...","charged":10,"paidToNode":9,"fee":1,...}}

curl localhost:8787/accounts/me -H "authorization: Bearer im_..."
# {"accountId":"...","balance":990,"held":0}
```

The worker logs what each job earned. To spend it, get an API key for the worker's own account and use it like the one above:

```sh
bun run worker api-key
# account  ...
# balance  9 credits
# api key  im_...
```

Each call makes a new key and retires the one before it.

To see a job survive a dead worker, start two workers (give the second its own `WORKER_KEY_FILE`), submit a job with a long `delayMs`, and kill the worker that took it. About 30 seconds later the other worker picks the job up and finishes it.

Settings, all environment variables:

| Variable | Used by | Default | What it sets |
|---|---|---|---|
| `DATABASE_URL` | coordinator | none | The Postgres to use. Without it the coordinator runs an embedded Postgres (PGlite) that keeps its data in `apps/coordinator/.data/`. That is for local development only. |
| `PORT`, `HOST` | coordinator | `8787`, `0.0.0.0` | Where the coordinator listens. |
| `STARTER_CREDITS` | coordinator | `1000` | The credits a new account starts with. |
| `FEE_PERCENT` | coordinator | `10` | The share of each job's price the network keeps, rounded down to a whole credit. |
| `SIGNUPS_PER_ADDRESS_PER_DAY` | coordinator | `5` | How many accounts one address can make in 24 hours. |
| `SIGNUPS_PER_DAY` | coordinator | `100` | How many accounts can be made in 24 hours in total. |
| `CLIENT_IP_HEADER` | coordinator | none | The request header that holds the caller's address, for when the coordinator runs behind a proxy. Without it, sign-ups are counted by the address of the connection, which behind a proxy is the proxy's own, so every caller counts as one address. Set it only to a header the proxy overwrites, or callers can pick their own address. |
| `COORDINATOR_URL` | worker | `http://localhost:8787` | The coordinator to connect to. |
| `WORKER_KEY_FILE` | worker | `~/.impossible-mesh/worker-key` | Where the worker keeps its keypair. |

### Deployment

The coordinator runs on [Railway](https://railway.com), in the project `impossible-mesh`, at:

```
https://coordinator-production-ca211763.up.railway.app
```

The project has two services:

| Service | What it is | Settings |
|---|---|---|
| `coordinator` | This repository, branch `main`. Railway rebuilds and redeploys it on every push to `main`. | Start command `bun run coordinator`, health check path `/health`, variables `DATABASE_URL` set to `${{Postgres.DATABASE_URL}}` and `CLIENT_IP_HEADER` set to `x-real-ip`, the header Railway's edge puts the caller's address in. Railway provides `PORT`. |
| `Postgres` | Railway's Postgres 18, with its own volume. | Defaults. The coordinator reaches it over Railway's private network. |

Those settings live on the Railway service and not in a config file, because Railway no longer accepts `railway.json` for new services. The coordinator creates its tables on start, so there is no migration step.

To join the network with a worker, on any machine with Bun:

```sh
bun install
COORDINATOR_URL=https://coordinator-production-ca211763.up.railway.app bun run worker
```

The worker only makes outbound HTTPS requests, so it works from behind a home router with nothing to open or forward. A machine that sleeps stops asking for jobs and gets none. If it sleeps while holding a job, the job goes to another worker about 30 seconds later.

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

## Decisions made

- **Stack:** TypeScript with Effect, and Bun for everything else.
- **Hosting:** the coordinator runs on Railway. Workers run on ordinary machines, starting with two Macs.
- **Storage:** Postgres for the queue and the ledger. Images go in Railway buckets.
- **Transport:** HTTP long-polling between workers and the coordinator.
- **Auth:** an API key for submitting jobs and reading them back. Workers need no account and no approval, only their own keypair.
- **Credits:** whole numbers in an append-only ledger in Postgres. The payer is charged up front, and the node is paid on delivery, less the network's fee.

## Open decisions

- **Image runtime:** how the TypeScript worker drives the image model, which likely needs Python.
- **Search source:** a search API, a free source, or an LLM with a search tool.
- **Image model:** SD Turbo or a FLUX.2 Klein class model, depending on what runs well on the worker machines.
- **Client:** an OpenAI-compatible image endpoint so existing apps can point at the network, or a custom API only.
- **Topology:** one coordinator for v0, and what a more decentralized version would look like later.
