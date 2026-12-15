# A crude decentralized inference network

**Status: the job loop, the credits ledger, image jobs, search jobs and verification work.** A new account gets starter credits. Submitting a job holds its price, a worker leases the job, heartbeats while it runs and returns a signed result, and is paid for it. The result comes back with a receipt that says which node ran it, on what machine, and where the credits went. A job whose worker goes quiet moves to another worker, and a job that fails is refunded with a reason (see [Repository](#repository)). Workers on Apple Silicon make images with FLUX.2 klein 4B, and any worker searches the web through DuckDuckGo. The network checks nodes with canary jobs and by re-running a sample of real jobs, and slashes and bans a node that returns wrong results (see [Verification](#how-results-are-checked)). The dashboard is not built yet. Some design choices are still open (see [Open decisions](#open-decisions)).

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
  - **image:** a small open text-to-image model running locally (FLUX.2 klein 4B), with a fixed seed so any job can be reproduced.
  - **search:** a web search task that returns a list of results (title, URL, snippet), from DuckDuckGo's page without scripts, with no key.
- Untrusted worker code runs in a VM.

### Credits ledger
- Append-only entries: faucet, grant, hold, earn, fee, refund, slash. A balance is the sum of the entries.
- A user pays when submitting a job. The node gets most of the price when it delivers, and the treasury keeps a fee.
- The treasury pays for canaries and re-runs, so honest nodes earn from checks too.
- A node's account is spendable like any other account: what it earns buys inference on the network.

### Verification
- **Signatures:** every result is signed by the node over the output hash, so anyone can check a receipt against the node's public key.
- **Sanity checks:** right format, right size, not blank.
- **Canaries:** jobs with a known answer that look like normal jobs. Search canaries have a fact the results must contain. Image canaries have a fixed prompt and seed, and their reference comes from two independent nodes agreeing.
- **Re-runs:** a share of real jobs is re-run on a different node. Images are compared by perceptual hash and search results by URL overlap. If the two disagree, a third node breaks the tie.
- **Probation, quarantine, ban:** a new node gets only canaries until one passes. A failed check costs credits and quarantines the node, and a second failure bans it.

## Job lifecycle

`queued -> leased -> done | failed`, with `leased -> queued` when a lease expires. Verification goes `unchecked | pending -> passed | failed | disputed`: a job nobody checks stays `unchecked`, and a job being re-run is `pending` until the re-runs are in.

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
| `apps/client` | `@impossible-mesh/client` | A small command line client for [style LoRAs](#style-loras): trains a folder of images and makes images with the LoRA. |
| `packages/protocol` | `@impossible-mesh/protocol` | The API contract, schemas and signing rules both sides share. The coordinator serves it and the worker derives a typed client from it. |

### What is built

The job loop, the credits ledger, image jobs, search jobs, verification, a status dashboard and [style LoRAs](#style-loras), end to end. An `echo` task lets the loop be tried without a model or a search engine:

| Endpoint | Who calls it | What it does |
|---|---|---|
| `POST /accounts` | anyone | Sign up. Returns an account id, an API key, shown once, and the starter credits. |
| `GET /accounts/me` | a client, with its API key | The account's balance, and how much of it is held for jobs still in flight. |
| `GET /accounts/me/entries` | a client, with its API key | The account's last 100 ledger entries. |
| `GET /prices` | anyone | What each kind of job costs, the network's fee and the starter credits. |
| `POST /jobs` | a client, with its API key | Submit a job. Holds its price, or answers 402 if the account cannot afford it. |
| `GET /jobs/:id` | a client, with its API key | Read a job: its status, its place in the queue or the node working on it, its output, a receipt with the node that ran it and what it cost, or why it failed. |
| `POST /jobs/:id/cancel` | a client, with its API key | Cancel a job that has not finished. It fails as `cancelled` and is refunded. |
| `GET /jobs/:id/image` | a client, with its API key | The image of a finished image job: a redirect to a download link that works for 5 minutes. 404 until the job is done. |
| `POST /moodboards` | a client, with its API key | Make an empty moodboard to train a [style LoRA](#style-loras) on. |
| `POST /moodboards/:id/images` | a client, with its API key | Add one image to a moodboard, with an optional caption. |
| `GET /moodboards/:id` | a client, with its API key | A moodboard and its images. |
| `GET /loras`, `GET /loras/:id` | a client, with its API key | The account's LoRAs, or one: its trigger word, file hash, score and verdict. |
| `GET /loras/:id/file`, `GET /loras/:id/renders/:n` | a client, with its API key | A LoRA's file and its test renders, as a redirect to a download link or the bytes. |
| `DELETE /loras/:id` | a client, with its API key | Delete a LoRA, its file and its test renders. |
| `GET /network` | anyone | The nodes online in the last minute, what they run, where they stand (see [Verification](#how-results-are-checked)), and how many jobs are waiting. |
| `GET /checks` | anyone | The last 100 checks the network made, newest first: which node, which job, passed, failed or disputed, and why in words. `?nodeId=` narrows it to one node. |
| `GET /nodes/:id` | anyone | One node's record: its standing, strikes, checks passed and failed, jobs done and its balance. |
| `GET /status` | anyone | Everything the status dashboard shows, in one read: the 200 nodes seen most recently and whether they are online, jobs by kind and state, jobs finished per hour over the last day, the newest jobs and checks, and credit totals. No job's input or output and no account. |
| `GET /` | anyone | The [status dashboard](#status-dashboard). |
| `POST /workers/poll` | a worker | Ask for a job. The coordinator holds the request open for up to 25 seconds until one turns up. A banned node is answered `403`. |
| `POST /workers/heartbeat` | a worker | Keep the lease on a job while it runs. |
| `POST /workers/result` | a worker | Hand in the output, signed, with the image for an image job. The worker is paid here. |
| `POST /workers/fail` | a worker | Give up on a job the model could not run. It fails as `model_error` at once. |
| `POST /workers/upload-link` | a worker | Where to upload the LoRA of a train job it holds. |
| `GET /workers/files/:jobId/:name`, `PUT /workers/uploads/:jobId/:part` | a worker | The files of a job it holds, and its LoRA upload, when the coordinator has no bucket. Both need the job's lease token. |
| `POST /workers/api-key` | a worker | Get an API key to the account the worker's earnings go to. |
| `GET /health` | anyone | Liveness check. |

- **Only clients need an API key.** Submitting a job, reading it back and reading the account take `Authorization: Bearer <api key>`, and an account only sees its own jobs and its own ledger. Everything a worker calls is open.
- **Anyone can join as a worker.** A worker makes its own Ed25519 keypair on first start and keeps its secret half, the node secret, in `~/.impossible-mesh/worker-key`. The public key is its node id. It signs each poll and each result with that key, so nobody else can act as that node.
- **Workers pull, the coordinator never pushes.** A job only goes to a worker that is asking for one at that moment. A machine that is asleep or offline is not asking, so it gets nothing.
- **Leases and heartbeats.** A leased job belongs to one worker for 30 seconds, and the worker heartbeats every 10 seconds to keep it. If the heartbeats stop, the lease runs out and the job goes back in the queue. After 3 attempts it is marked failed and its price goes back to the payer.
- **Receipts.** A finished job carries the node id, when it started and finished, the hash of the output and the node's signature over it, so anyone can check the result against the node's public key. It also says what the job cost and how that was split: `charged` = `paidToNode` + `fee`.

### Submitting a job

`POST /jobs` takes the task and how the network should handle it:

```json
{
  "input": { "task": "image", "prompt": "a lighthouse at dusk", "width": 1024, "height": 1024 },
  "expiresInSeconds": 900,
  "nodes": ["<node id>"],
  "clientRef": "my-own-id-42"
}
```

Only `input` is required.

- **`expiresInSeconds`:** a job that no node has taken by then fails as `expired` and is refunded, so a job sent while every machine sleeps does not run hours later for nobody. Once a node has it, it runs to the end.
- **`nodes`:** only these nodes may take the job. The network checks only a sample of results, so a client that wants to keep its prompts away from strangers, or to trust every result it gets back, lists its own nodes. A re-run of such a job also only goes to these nodes.
- **`clientRef`:** the client's own id for the job. Submitting again with a reference the account has used returns the job made the first time and charges nothing, so a submit that timed out is safe to retry.

A job that fails says why in `error.code`:

| Code | Meaning |
|---|---|
| `expired` | No node took it before its expiry. |
| `cancelled` | The client cancelled it. |
| `attempts_exhausted` | Three nodes took it and each went quiet. |
| `model_error` | The node reported that its model or search engine failed. |
| `invalid_output` | The coordinator refused the result: the image is blank, the wrong size, or not the one the output describes, there are more search results than asked for, or a LoRA is missing, not the file the output describes, or untrained. |
| `timed_out` | A train job ran 3 times as long as its steps should take. |

Every failed job is refunded. A job can also be `done` and still refunded: when a re-run shows its result was wrong, `verification` turns `failed`, `refunded` turns true and the payer gets the price back. While a job is queued, `queuePosition` says how many jobs of its kind are ahead of it. While it runs, `leasedBy` and `leasedAt` say which node has it, and `attempts` goes up when it moves to another node.

### Client accounts

A client is an app that sends jobs for its own users, such as dream-study's Darkroom. Instead of signing up, it is set up by the operator in the coordinator's `CLIENT_ACCOUNTS` setting, with as many credits as the operator wants to give it:

```sh
bun run client-key darkroom 1000000000
# API key, for the client only:  im_...
# Entry for CLIENT_ACCOUNTS:     darkroom:<sha256 of the key>:1000000000
```

The key goes in the client's own settings and nowhere else. The coordinator only gets the entry, which holds the key's SHA-256, so the coordinator's settings never hold a key that works. Several clients are separated by commas.

On every start the coordinator makes the accounts match the setting:

- A listed client has an account, named after it, that its key opens. A new key in the entry replaces the old one, which stops working.
- The last number is all the credits the client is granted over its life. When it is more than the client has been granted so far, the difference is added as one `grant` entry. Raising it later tops the client up. Lowering it takes nothing back, since the ledger is only ever added to.
- A client taken out of the setting keeps its account and its credits, but its key stops working. Listing it again brings it back.

Granted credits are new credits, like starter credits, and are spent like any other. A client's job is held, paid to the node and split with the treasury exactly as anyone else's, so a client with a large grant costs the nodes nothing. The dashboard shows what was granted apart from starter credits, and what clients hold apart from users.

### Image jobs

An image job asks for a prompt at one of the sizes the coordinator accepts. By default those are about one megapixel each: 1024x1024, 896x1152, 1152x896, 768x1344 and 1344x768. Another size is refused with a 400 that lists them. `seed`, `model` and `steps` are optional. When the seed is missing, the coordinator picks one and stores it in the input before the job is queued, so running the same input again makes the same image. A job that names a `model` only goes to nodes that list it.

The finished job's output says what was made, and the image's bytes stay out of it so that polling stays light:

```json
{
  "task": "image",
  "image": { "sha256": "...", "mime": "image/png", "width": 1024, "height": 1024, "bytes": 1534022 },
  "model": "flux2-klein-4b",
  "seed": 1612977122,
  "steps": 4,
  "ms": 21400
}
```

The node signs the hash of this output, and the output holds the image's SHA-256, so the receipt's signature covers the image too. `GET /jobs/:id/image` answers with a redirect to the image in the bucket. Images are deleted 24 hours after the job is done, so a client should copy what it wants to keep.

The worker hands the image to the coordinator inside its signed result, and the coordinator puts it in the bucket. Workers never hold the bucket's keys. Before it accepts a result, the coordinator checks that the image is a PNG, JPEG or WebP of the size that was asked for, that its SHA-256 and size match the output, that it was made with the job's seed, and that it is not blank. The blank check is crude: an image that compresses to less than a byte for every 64 pixels is taken to be a flat colour.

### Search jobs

A search job asks for a query and, optionally, how many results to return, from 1 to 20:

```json
{ "input": { "task": "search", "query": "tallest lighthouse in europe", "limit": 5 } }
```

When `limit` is missing, the coordinator stores 10 in the input before the job is queued, so every node that runs the job is asked for the same number. `engine` is optional too: a job that names one only goes to nodes that list it. The only engine for now is `duckduckgo`.

The output lists the results in the engine's order, best first:

```json
{
  "task": "search",
  "engine": "duckduckgo",
  "results": [
    { "title": "Lighthouse - Wikipedia", "url": "https://en.wikipedia.org/wiki/Lighthouse", "snippet": "A lighthouse is a tower ..." }
  ],
  "ms": 640
}
```

The node signs the hash of this output, so the receipt's signature covers the results. Before it accepts them, the coordinator checks that there are no more than the job asked for, that each links to an `http` or `https` page, that no page is listed twice, and that they come from the engine the job named. No results is a fair answer, since some queries match nothing.

The worker searches [DuckDuckGo's page without scripts](https://html.duckduckgo.com/html/), which needs no key and no account. It asks for results from the same region on every node (`us-en`), so two nodes running one query find much the same pages, and it leaves at least 2 seconds between its queries. DuckDuckGo shows a bot check to a machine that searches a lot. When that happens, or a search fails in any other way, the job fails as `model_error` and is refunded, and the worker stops offering search for 10 minutes so it does not fail every search job in the queue. DuckDuckGo's terms forbid reselling its results. That is fine for a test network, but it has to change before credits pay out money.

### Style LoRAs

A client can train a style LoRA from a moodboard of 20 to 40 of its own images, then make images in that style. It is a prototype, built for one Mac mini M4 Pro with 24 GB of memory: that machine trains the LoRA and also scores it, so nothing checks one node's training against another's.

The steps, as a client calls them:

1. `POST /moodboards` with `{ "rights": "own" }` makes an empty moodboard. `rights` is the client's statement that it owns the images or may train on them. It is required, and it is kept with the LoRA.
2. `POST /moodboards/:id/images` adds one image, as base64, with an optional caption: `{ "image": "...", "caption": "a cat on a wall" }`. The coordinator shrinks it to fit 1024x1024, keeps it as PNG or JPEG, and refuses a copy of an image already on the board, an image it cannot read, and a 41st image.
3. `POST /jobs` with `{ "input": { "task": "train", "moodboard": "<id>", "steps": 500 } }`. `steps` is 200 to 1500 and is rounded to whole passes over the images, so 500 steps on 18 training images become 504. `trigger` and `seed` are optional: the trigger is the made-up word that calls up the style, such as `mshtlubew`, and the coordinator picks one when it is missing. The price is held for every step, and a moodboard can only be trained once.
4. `GET /jobs/:id` while it runs: `progress` says the step, the steps in all and about how long is left.
5. `GET /loras/:id` once it is done. The LoRA's id is the train job's id. `GET /loras/:id/file` downloads the `.safetensors` file, and `GET /loras/:id/renders/:n` the test images. `GET /loras` lists the account's LoRAs and `DELETE /loras/:id` deletes one, with its file and test images.
6. `POST /jobs` with an image job that names the LoRA: `{ "task": "image", "prompt": "a harbour at dawn", "width": 1024, "height": 1024, "lora": { "id": "<id>", "scale": 0.75 } }`. `scale` is optional, 0.75 by default. It costs 80 credits and only goes to nodes that make images with LoRAs. The worker adds `, in the style of <trigger>` to the prompt, and the output says which LoRA it used: `"lora": { "sha256": "...", "scale": 0.75 }`.

A moodboard, its LoRAs and the images made with them belong to the account that made them. Another account cannot read or use them.

What the node does with a train job:

- **It gets the images.** The coordinator holds out 4 images of the moodboard, picked by the job's seed, and trains on the rest. Each comes with a caption: the client's caption with `, in the style of <trigger>` added, or `an image in the style of <trigger>`. With a bucket, the node downloads each image through a link that works for an hour. Without one it reads them from the coordinator.
- **It trains.** It runs `mflux-train` on FLUX.2 klein base 4B (Apache 2.0) at 512 px, rank 16, 8-bit, with gradient checkpointing and low-memory mode, the settings that ran on the M4 Pro at about 8.3 s a step and 13 GB at most. `TRAIN_CONFIG` replaces those settings with a JSON file of mflux-train's own. While the Mac trains, `caffeinate` keeps it awake. A run that is more than 2.5 times slower than expected over 20 steps is given up, since the Mac is then swapping, as it did with Docker Desktop's VM running.
- **It reports progress.** The steps go to the coordinator with each heartbeat. A train job's lease is 2 minutes, not 30 seconds, and the heartbeats keep it.
- **It survives a restart.** mflux-train saves a checkpoint every 100 steps in `~/.impossible-mesh/train/<job id>`. When a node loses the job, say to a restart, and gets it back, it goes on from its last checkpoint, and that does not count as another attempt. A job that has run 3 times as long as its steps should take, at 8.3 s a step, fails as `timed_out` and is refunded.
- **It scores the LoRA.** It renders 4 fixed prompts at 512 px with the LoRA and without it, with the same seed, through the distilled klein 4B at scale 0.75. Then CLIP ViT-B/32 measures how much closer the LoRA brings the renders to the 4 held-out images (style), and how much further it takes them from their prompts (prompt likeness). If the scoring fails, the LoRA is delivered unscored.
- **It uploads the LoRA.** The node asks `POST /workers/upload-link` for where to put it: a link into the bucket that works for an hour, or slices of 8 MB sent to the coordinator when there is no bucket. The 8 test renders go with the signed result.

The coordinator then checks what came back before it pays:

- The file is the size and SHA-256 the output says, and is a safetensors file of LoRA pairs whose B matrices are not all zero. mflux starts every B matrix at zero, so a LoRA that was never trained is caught from the file alone.
- The trigger, steps and seed are the ones the job asked for, and the renders are images of the size and hash the output lists, and not blank.
- No render made with the LoRA is a near copy of a moodboard image: 10 or fewer of 64 bits apart by perceptual hash.

A file that fails is `invalid_output` and refunded. A file that passes is paid in full, and its LoRA gets a verdict that the client reads with it: `passed` when the style moved at least 0.01 towards the held-out images and prompt likeness fell by at most 0.03, `low` when it did not or a render is a near copy, and `unscored` when the node could not score it. A low verdict moves no credits, since the node that trained is the node that scored. Train jobs and images made with a LoRA are not re-run, and there is no train canary.

The moodboard's images are deleted once its LoRA is trained, or a day after it was made when no train job is using it. The LoRA and its test renders stay until the client deletes them. A worker keeps the LoRAs it renders with in `~/.impossible-mesh/loras`, up to 2 GB, and deletes a train job's folder once its LoRA is delivered.

#### Training a LoRA on the Mac mini

On the Mac mini, with mflux installed:

```sh
WORKER_TRAIN=on bun run worker
# training LoRAs with flux2-klein-base-4b when 16 GB are free
```

The worker offers training only when `mflux-train` is on its `PATH`, the machine has at least 24 GB, and it renders images with LoRAs. Before each poll it asks macOS how much memory is free, and asks for train jobs only when 16 GB are. The first train job downloads klein base 4B, about 16 GB. Scoring needs `torch` and `transformers`, which mflux already installs, so the worker runs the scoring script with the Python of mflux-train's own environment, or `TRAIN_PYTHON`.

Then, from any machine, `bun run client` trains a folder of images:

```sh
export MESH_API_KEY=im_...
export COORDINATOR_URL=https://coordinator-production-ca211763.up.railway.app

bun run client train ./moodboard --own --steps 500
# moodboard ...: uploading 24 images
# train job ...: 500 steps, trigger "mshtlubew", 7500 credits held
# 4:00:22 PM  running, step 129 of 500, about 51 min left
# ...
# verdict  passed: The LoRA learned the style: style +0.090 towards the held-out images, prompt likeness -0.010
# saved the LoRA, 8 test renders and the receipt in lora-3d9e49d1

bun run client image "a harbour at dawn" --lora <id> --out harbour.png
```

A `.txt` file beside an image, with the same name, is its caption. `client job <id>` watches a job that is already running, `client loras` lists the LoRAs, `client lora <id>` fetches one again and `client delete-lora <id>` deletes one.

### How results are checked

A node could return noise and still be paid, so the coordinator checks nodes in two ways, and anyone can read what it found at `GET /checks` and `GET /nodes/:id`.

- **Canaries.** A canary is a job the network sets itself, paid for by the treasury. It reaches a node like any other job, with nothing to tell it apart. An echo canary has to come back unchanged, and a search canary asks for something well known, such as `python programming language`, whose results must include the official site (`python.org`). An image canary is one of 8 fixed prompts with a fixed seed and 4 steps. Its right answer is learned, not set: the first two nodes whose images agree become its reference, and every later node that gets the same canary is judged against them. Until two agree, a canary proves nothing about anyone.
- **Re-runs.** Each finished client job has a 10% chance of being run again on another node, paid for by the treasury, with the same input, model, steps and engine. Once two nodes agree, every result is judged against theirs. If they disagree, a third node breaks the tie, and if no two of three agree the job is `disputed` and nobody is blamed. A re-run that no node takes within an hour expires and another is tried. A job is re-run at most twice, so if neither re-run is taken it ends up `unchecked`. The client's job shows `verification: "pending"` while its re-runs run.
- **Standing.** A new node is on **probation** and gets only canaries until it passes one. Then it is **active** and gets real jobs, plus a canary about once an hour. A node that fails a check is slashed 100 credits, the payer of the job is refunded, and the node goes into **quarantine**: back to canaries only, and the jobs it holds go to other nodes. Passing a canary makes it active again, but the strike stays. A second failure **bans** it: the coordinator answers its polls with `403` and the worker stops. A check with no conclusive answer, such as a search canary that found nothing at all, counts as `disputed` and costs nobody anything.

How two results are compared depends on the task:

| Task | Results agree when |
|---|---|
| `echo` | The text is identical. |
| `search` | Both came from the same engine, and at least half of the shorter list of URLs is in the other, in any order. Search results drift between machines and minutes, so they never match exactly. |
| `image` | Their perceptual hashes differ in at most 16 of 64 bits. |

Images are not byte for byte the same across machines: the same model, prompt, seed and steps on two Macs give images that look the same but differ in their pixels, and quantizing the model changes them a little more. So the coordinator does not compare the bytes. When it accepts an image, it shrinks it to 32x32 grey pixels, takes the lowest 8x8 frequencies of its cosine transform, and keeps one bit for each: above the median or not. That hash survives re-encoding, small changes of colour and noise, and changes when the picture does. On synthetic test images, small changes to the same picture moved the hash by up to 16 bits, re-encoding as JPEG moved it by none, a different picture differed in 26 or more, and noise in 28 or more. The 16-bit threshold comes from those test images and should be checked against images from real Macs: the `detail` of each image check in `GET /checks` says how many bits differed.

#### Watching it catch a bad worker

`bun run worker --cheat` runs a deliberately bad worker. It offers echo, images and search, and returns wrong results for all of them: echo reversed, images of noise with a real hash, and search results that all point at `example.com`. Its results are signed properly, so only checking the results can catch it. Start one beside honest workers and watch `GET /checks`: it starts on probation, fails its first canary and goes into quarantine, fails a second and is banned, and the worker exits. Its balance at `GET /nodes/<id>` ends below zero. A node on probation gets an image canary only once two honest workers have agreed on one. Until then it gets an echo or search canary, which catches this worker at once.

### Status dashboard

The coordinator's root address is a dashboard of the network, open to anyone like `GET /checks`:

```
https://coordinator-production-ca211763.up.railway.app/
```

It shows which nodes are online and where they stand, the queue, the jobs finished each hour over the last day, the newest jobs and checks, and where the credits are. It reads `GET /status` every 5 seconds while the tab is open, and stops while the tab is hidden. The report is worked out at most once every 2 seconds however many dashboards are open, and its reads are left out of the coordinator's log.

The newest jobs show their kind, who they were for (a client, a canary or a re-run), how they went and which node ran them. They never show what a job asked for, what came back, or which account asked.

The page is `apps/coordinator/dashboard/index.html` and its script `apps/coordinator/dashboard/main.ts`, plain TypeScript with no framework. The coordinator builds the script with `Bun.build` when it starts, so there is no build step. If that build fails, the coordinator logs why and keeps serving everything else. The script reads the report's types from `@impossible-mesh/protocol`, so `bun run typecheck` catches a change to `/status` that the page does not follow.

Credits are whole numbers. With the default settings a new account starts with 1000, an `echo` job costs 10, an image 50 and a search 10, and the network keeps 10% of each price.

- **The ledger is a list of entries that is only ever added to.** An account's balance is the sum of its entries. The database refuses to change or delete an entry.

  | Entry | Amount | When |
  |---|---|---|
  | `faucet` | + | Starter credits for a new account. |
  | `hold` | − | The price of a job, taken from the payer when the job is submitted. |
  | `earn` | + | The node's share, when it delivers the job. |
  | `fee` | + | The network's share of a delivered job, kept by the treasury account. |
  | `refund` | + | The price of a job that failed, returned to the payer. |
  | `slash` | − | A penalty taken from a node's account when it fails a check. It can take the balance below zero. |

- **A job's entries add up to zero, unless its node was caught.** The payer's `hold` is matched either by the node's `earn` plus the `fee`, or by a `refund`. Each of those is written in the same transaction as the job's change of status, and the database allows one outcome per job, so credits are neither lost nor paid twice. A job that goes back in the queue stays held. The one exception is a job that failed a check: its node keeps its `earn` but is slashed, and the payer is refunded. The database refuses that refund unless the slash is already written. The slash is not paid to anyone, so with the defaults a caught node loses more than the refund costs.
- **Out of credits is a clear answer.** `POST /jobs` answers `402` with the job's price and the account's balance. Nothing is queued and nothing is charged.
- **A node's earnings are spendable.** Each node has its own account, made the first time it earns. `bun run worker api-key` asks the coordinator for an API key to it, signed with the node's key, and that key submits jobs like any other. Node accounts get no starter credits.
- **Sign-ups are rationed, because each one gives away credits.** One address (an IPv4 address or an IPv6 /64) can make 5 accounts a day, and everyone together 100. Past that, `POST /accounts` answers `429` with the seconds to wait. The coordinator keeps a hash of each address for a day to count this, and nothing longer.

The treasury pays for canaries and re-runs like any client, so an honest node earns from checks too. Nothing stops the treasury going below zero.

Not built yet: several nodes paying into one account.

### Running it

You need Bun 1.4 or newer, and nothing else. Bun runs the TypeScript sources directly, so there is no build step.

```sh
bun install
bun run coordinator   # listens on port 8787
bun run worker        # in a second terminal, or on another machine
```

The worker asks two questions each time it starts in a terminal:

```
? Coordinator address › localhost:8787
? Node secret (Enter keeps node DC2ysn4g…) ›
```

- **Coordinator address.** The first time, type the address, such as `localhost:8787` or the [deployed coordinator](#deployment). An address without `http://` or `https://` is taken to be https, except `localhost` and `127.0.0.1`, which are taken to be http. The worker saves it in `coordinator-url`, beside the node secret, and fills it in the next time, so Enter keeps it.
- **Node secret.** Enter keeps the saved one, or makes a new one the first time. To make another machine the same node, paste the secret from its `~/.impossible-mesh/worker-key`. The secret is never shown as it is typed. When a pasted secret replaces a different one, the old one is kept beside it as `worker-key.<first 8 characters of its node id>.old`, so its node and its credits are not lost by mistake. Both machines then work as one node, with one history and one balance.

Started anywhere else, such as from a script or a service, the worker asks nothing: it uses the saved address and secret, or `http://localhost:8787` and a new secret when nothing is saved. `COORDINATOR_URL` always wins over the saved address and skips its question. `try-image` and `try-search` ask nothing, since they do not use the network.

`bun run dev:coordinator` and `bun run dev:worker` do the same and restart on file changes. The coordinator also serves its OpenAPI document at `/openapi.json`.

Then sign up and run a job:

```sh
curl -X POST localhost:8787/accounts
# {"accountId":"...","apiKey":"im_...","balance":1000}

curl -X POST localhost:8787/jobs \
  -H "authorization: Bearer im_..." -H "content-type: application/json" \
  -d '{"input":{"task":"echo","text":"hello","delayMs":5000}}'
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

#### Making images on a Mac

The worker makes images with [mflux](https://github.com/filipstrand/mflux), which runs FLUX.2 klein 4B on Apple Silicon. Install it once, with [uv](https://docs.astral.sh/uv/):

```sh
uv tool install mflux
```

A worker that finds `mflux-generate-flux2` on its `PATH` offers images as well as echo. Before joining the network, make one image on the machine. The first run downloads the model's weights, about 15 GB, which takes a while:

```sh
bun run worker try-image "a lighthouse at dusk"
# saved image.png: 1024x1024
# model flux2-klein-4b, 4 steps, 21400 ms
```

On a Mac with 16 GB of memory, `IMAGE_QUANTIZE=8` makes the model smaller and a little faster.

#### Searching

Every worker searches unless `WORKER_SEARCH=off`. To check that DuckDuckGo answers the machine before joining the network:

```sh
bun run worker try-search "tallest lighthouse in europe"
# 1. <title>
#    <url>
#    <snippet>
# ...
# duckduckgo, 10 results, 640 ms
```

Settings, all environment variables:

| Variable | Used by | Default | What it sets |
|---|---|---|---|
| `DATABASE_URL` | coordinator | none | The Postgres to use. Without it the coordinator runs an embedded Postgres (PGlite) that keeps its data in `apps/coordinator/.data/`. That is for local development only. |
| `PORT`, `HOST` | coordinator | `8787`, `0.0.0.0` | Where the coordinator listens. |
| `STARTER_CREDITS` | coordinator | `1000` | The credits a new account starts with. |
| `FEE_PERCENT` | coordinator | `10` | The share of each job's price the network keeps, rounded down to a whole credit. |
| `SIGNUPS_PER_ADDRESS_PER_DAY` | coordinator | `5` | How many accounts one address can make in 24 hours. |
| `SIGNUPS_PER_DAY` | coordinator | `100` | How many accounts can be made in 24 hours in total. |
| `IMAGE_PRICE` | coordinator | `50` | What an image job costs. |
| `SEARCH_PRICE` | coordinator | `10` | What a search job costs. |
| `TRAIN_STEP_PRICE` | coordinator | `15` | What each step of a train job costs. |
| `LORA_IMAGE_PRICE` | coordinator | `80` | What an image made with a LoRA costs. |
| `TRAIN_MIN_FREE_GB` | coordinator, worker | `16` | How much free memory a node needs to be given a train job, and to ask for one. |
| `IMAGE_SIZES` | coordinator | `1024x1024,896x1152,1152x896,768x1344,1344x768` | The image sizes the coordinator accepts. |
| `S3_BUCKET`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | coordinator | none | The bucket images are kept in. Without them images are kept in Postgres, which is for local development only. |
| `S3_REGION`, `S3_URL_STYLE` | coordinator | `auto`, `virtual` | The bucket's region, and whether its URLs put the bucket in the host name (`virtual`) or the path (`path`). |
| `RERUN_PERCENT` | coordinator | `10` | The share of finished client jobs that are run again on another node. `0` turns re-runs off. |
| `CANARY_EVERY_MINUTES` | coordinator | `60` | How often an active node gets a canary. |
| `SLASH_CREDITS` | coordinator | `100` | What a node loses for each failed check. |
| `IMAGE_MATCH_BITS` | coordinator | `16` | How many of the 64 bits of two images' perceptual hashes may differ for them to agree. |
| `SEARCH_MATCH_PERCENT` | coordinator | `50` | How much of the shorter list of search results must be in the other for them to agree. |
| `CLIENT_ACCOUNTS` | coordinator | none | The [client accounts](#client-accounts) and the credits granted to each, as `NAME:KEY_SHA256:GRANT`, separated by commas. `bun run client-key <name> <credits>` makes a key and its entry. |
| `CLIENT_IP_HEADER` | coordinator | none | The request header that holds the caller's address, for when the coordinator runs behind a proxy. Without it, sign-ups are counted by the address of the connection, which behind a proxy is the proxy's own, so every caller counts as one address. Set it only to a header the proxy overwrites, or callers can pick their own address. |
| `COORDINATOR_URL` | worker | the saved address | The coordinator to connect to. Wins over the saved address and skips the question for it. Without either, `http://localhost:8787`. |
| `WORKER_KEY_FILE` | worker | `~/.impossible-mesh/worker-key` | Where the worker keeps its node secret. The coordinator's address is saved beside it, in `coordinator-url`. |
| `WORKER_IMAGES` | worker | `auto` | `auto` offers images when mflux is installed, `off` never does. |
| `IMAGE_MODEL` | worker | `flux2-klein-4b` | The mflux model to run. |
| `IMAGE_STEPS` | worker | `4` | The steps for a job that does not ask for a number. |
| `IMAGE_QUANTIZE` | worker | none | Quantize the model to 3, 4, 5, 6 or 8 bits: less memory, a little faster, a little worse. |
| `WORKER_SEARCH` | worker | `auto` | `auto` searches with DuckDuckGo, `off` never does. |
| `SEARCH_USER_AGENT` | worker | `Mozilla/5.0 (compatible; impossible-mesh-worker/0.0.0)` | What the worker tells DuckDuckGo it is. |
| `WORKER_DEVICE` | worker | the CPU and memory | The machine as shown on receipts, such as `Apple M2 Pro, 32 GB`. |
| `WORKER_TRAIN` | worker | `off` | `on` trains LoRAs when `mflux-train` is installed, the machine is big enough and it renders with LoRAs. |
| `TRAIN_MIN_MEMORY_GB` | worker | `24` | The least memory a machine needs to train. |
| `IMAGE_LORA` | worker | `auto` | Whether the worker makes images with a LoRA: `auto` on a machine with 24 GB or more, `on` or `off`. |
| `WORKER_HOME` | worker | `~/.impossible-mesh` | Where the worker keeps train jobs' folders and the LoRAs it renders with. |
| `TRAIN_MODEL` | worker | `flux2-klein-base-4b` | The model LoRAs are trained on. |
| `TRAIN_CONFIG` | worker | none | A JSON file of mflux-train settings to use instead of the worker's own. The worker still sets the images, steps, seed and where the output goes. |
| `TRAIN_SECONDS_PER_STEP` | worker | `8.3` | How long a step should take. A run more than 2.5 times slower is given up. |
| `TRAIN_PYTHON` | worker | the Python of `mflux-train` | The Python that runs the CLIP scoring. |
| `CLIP_MODEL` | worker | `openai/clip-vit-base-patch32` | The CLIP model that scores LoRAs. |
| `LORA_CACHE_GB` | worker | `2` | How much space the LoRAs the worker renders with may take. |
| `MESH_API_KEY`, `COORDINATOR_URL` | client | none, `http://localhost:8787` | The API key the client uses, and the coordinator it talks to. |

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

Those settings live on the Railway service and not in a config file, because Railway no longer accepts `railway.json` for new services. The coordinator creates its tables on start, so there is no migration step. When it first starts with verification, every node it already knows goes on probation and has to pass a canary before it gets client jobs again.

Images go in the project's Railway bucket `images`, in Amsterdam. The `coordinator` service reads it through variables that point at the bucket's own: `S3_BUCKET=${{images.BUCKET}}`, `S3_ENDPOINT=${{images.ENDPOINT}}`, `S3_REGION=${{images.REGION}}`, `S3_ACCESS_KEY_ID=${{images.ACCESS_KEY_ID}}` and `S3_SECRET_ACCESS_KEY=${{images.SECRET_ACCESS_KEY}}`. On start the coordinator logs which bucket it uses, or warns that it is keeping images in Postgres when those variables are missing. Railway buckets have no rules for deleting old files, so the coordinator deletes each image itself 24 hours after its job is done.

To join the network with a worker, on any machine with Bun:

```sh
bun install
bun run worker
# ? Coordinator address › coordinator-production-ca211763.up.railway.app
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
- **Image model:** FLUX.2 klein 4B (Apache 2.0, 4 steps). The worker runs mflux's command line for each job, so the model runs in Python while the worker stays in TypeScript.
- **Transport:** HTTP long-polling between workers and the coordinator.
- **Auth:** an API key for submitting jobs and reading them back. Workers need no account and no approval, only their own keypair.
- **Search source:** DuckDuckGo's page without scripts, with no key, so any worker can serve search with nothing to sign up for.
- **Credits:** whole numbers in an append-only ledger in Postgres. The payer is charged up front, and the node is paid on delivery, less the network's fee.
- **Verification:** canaries and a 10% sample of re-runs, compared by perceptual hash for images and by URL overlap for search. Two strikes ban a node.
- **Style LoRAs:** trained with mflux-train on FLUX.2 klein base 4B at 512 px, on one Mac mini M4 Pro, which also scores them with CLIP. The LoRA file is checked by the coordinator, the score is shown but moves no credits, and the node is paid on delivery.

## Open decisions

- **Client:** an OpenAI-compatible image endpoint so existing apps can point at the network, or a custom API only.
- **Topology:** one coordinator for v0, and what a more decentralized version would look like later.
- **Ban evasion:** a banned node can make a new keypair and join again on probation. It then has to pass a canary before it sees a client job, so a ban costs a cheater time and one canary, not much more. Making that costly needs something a node puts at stake, such as credits held as a deposit.
- **Checking LoRAs:** the node that trains a LoRA also scores it, which is fine while one trusted Mac does all the training. A network of strangers would need another node to score it, and a price for a LoRA that scores low.
- **Lazy nodes:** a node that runs fewer steps than asked, or a smaller model, makes an image that may still pass the hash. Only the timing on its receipt hints at it.
