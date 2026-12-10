# Scaling plan — ~4000 concurrent users on an 8-core / 16 GB host

Context: a JMeter test with 2000 threads against the production stack produced
nginx **502 Bad Gateway** errors. Root causes found in the old config:

1. Backend container capped at **0.5 CPU / 2 GB** — a single Node process
   throttled to half a core, with per-request JWT `console.log`s (sync I/O).
2. **Listen backlog 511** (Node default) — bursts of simultaneous connects
   were dropped/refused before the app could accept them (nginx
   `proxy_connect_timeout 5s` → 502).
3. Compiles: each spawns `arduino-cli` subprocesses on a 2-CPU worker;
   unbounded concurrency → CPU/memory saturation, backend held connections
   open waiting, until the 2 GB-capped backend was OOM-killed and restarted
   (`restart: always`), during which every `/api` request 502'd.
4. nginx frontend capped at 0.25 CPU with the image-default
   `worker_connections 1024`, and `Connection: upgrade` on plain API calls
   defeating upstream keepalive — 2000 users exceeded nginx before the backend.
5. MongoDB default pool (100) queued auth/DB queries behind 2000 users.

## Resource allocation (this host: 8 vCPU / 16 GB)

CPU/mem **caps** below are hard cgroup ceilings (top-level and
`deploy.resources` kept in sync in `docker-compose.prod.yml`); reservations
are soft guarantees. Totals: **8.0 CPU, 12.5 GB RAM**, leaving ~3.5 GB for
OS + Docker + page cache.

| Service | CPU cap (res.) | RAM cap (res.) | Why this size |
|---|---|---|---|
| mongodb | 1.5 (0.75) | 3 GB (1 GB) | Auth/session queries for 4000 users; 1 GB WiredTiger cache; pool raised to 200 on the client |
| backend | 2.0 (0.75) | 2 GB (1 GB) | Single Node process (see "Why one backend process" below). Libuv threads (crypto/fs/DNS) + GC share the 2 cores with the event loop; heap capped at 1536 MB (`NODE_OPTIONS`) inside the 2 GB container |
| compiler-worker | 3.0 (1.5) | 6 GB (3 GB) | `arduino-cli` bursts are RAM-hungry; compile pool points = 5120 MB (`COMPILE_POOL_MB`) ⇒ ~3–4 concurrent compiles, excess fails fast with 503 (never queued) |
| network-gateway | 0.5 (0.25) | 512 MB (128 MB) | Boards-per-gateway is far below user count |
| frontend (nginx) | 0.75 (0.5) | 512 MB (256 MB) | Serves static itself; `worker_connections 8192`, gzip, proxying |
| health-agent | 0.25 (—) | 512 MB (128 MB) | Watchdog only |

Every service gets `ulimits.nofile 65535` (except health-agent). Host kernel:
`net.core.somaxconn` ≥ 4096 and `net.ipv4.ip_local_port_range` widened if
JMeter runs from the same host (ephemeral-port exhaustion masquerades as
server 502s).

## Why one backend process (no replicas/cluster)

Live-simulation classroom sessions keep state in **in-memory Maps**
(`liveSimulationService.js`: `sessionsByCode`, `sessionClients`). Replicas or
Node cluster workers would split a session across processes (teacher on one,
students on another) and break live classes. So we scale vertically:

- backlog 511 → **4096**, keepalive timeouts tuned,
- per-request auth logging removed (sync console I/O per request),
- Mongo pool 100 → **200** (`MONGO_POOL_SIZE`), min pool 20,
- nginx upstream keepalive pool (64) + plain-API `Connection: ''`
  (the old `Connection: upgrade` on every API call disabled reuse),
- compiles already fail fast (resource pool → 503, never queued) — under
  overload, excess compiles get a clean 503 instead of taking the stack down.

**Next step beyond ~4000–6000 users:** externalize live-session state
(e.g. Redis pub/sub) so the backend can run 2–3 replicas behind the nginx
upstream (`least_conn`), then scale each replica at ~1.5 CPU / 2 GB.

## Swap: does it help?

Swap is a **safety net, not capacity**:

- **Helps**: compile spikes (`arduino-cli` + ccache can transiently spike
  RAM), Docker/page-cache pressure, and preventing the kernel OOM-killer
  from killing the backend (a 502 storm) during a burst. With zram
  (compressed RAM swap) it's cheap and fast for cold/idle pages — this repo's
  dev host runs 8 GB zram.
- **Hurts if relied on**: if the working set routinely exceeds RAM, swapping
  (even zram) shows up as latency cliffs and *slower* compiles (page faults
  in the hot path). Containers also can't swap beyond the host's swap —
  cgroup `mem_limit` is RAM-only, so a container at its cap gets OOM-killed
  regardless of host swap. Swap protects the **host/other containers** and
  non-capped processes; it does not raise a container's memory ceiling.

Recommendation for this host: **4–8 GB zram** (preferred) or a 4 GB swapfile
on SSD, `vm.swappiness=10`. Treat any sustained swap use during a load test
as a sign to raise the relevant container's `mem_limit` / lower compile
concurrency — not as headroom to spend.

```bash
# swapfile variant (if zram unavailable)
sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
sudo sysctl vm.swappiness=10
```

## Re-running the load test (JMeter guidance)

- **Ramp-up matters**: 4000 threads at once is a connection-storm test
  (backlog/SYN), not a throughput test. Ramp over 5–10 min; keep a separate
  short "connection storm" test if you want that scenario.
- **Think time**: real simulator users spend seconds reading/typing.
  4000 threads with 1–3 s think time ≈ 1300–4000 requests/s peak — size
  expectations accordingly; 4000 threads hammering with no think time is
  ~10× a real classroom.
- **Endpoint mix**: mostly static assets (nginx) + light API (auth, project
  lists). Compiles are the expensive outliers: keep them ≤2–3% of requests
  in the user-load test, and test compile capacity separately (expect clean
  503s beyond ~3 concurrent compiles — that's the pool working, not an error).
- **Pass criteria**: error rate < 1%, no 502s, backend container CPU < cap,
  `docker inspect` restart count unchanged, OOMKilled = false.
- **Watch during the test**: `docker stats`, nginx error log
  (`grep upstream` — "prematurely closed" = backend died,
  "connect() failed" = backlog/down, "timed out" = saturation),
  `free -h` / swap use, `ss -s`.

## What changed in code/config

Backend (`openhw-studio-backend`):
- `src/middleware/authMiddleware.js` — removed per-request auth `console.log`s.
- `src/db/connections.js` — pool 200 (env `MONGO_POOL_SIZE`), timeouts.
- `src/server.js` — listen backlog 4096 + keepalive/header timeouts (both roles).
- `docker-compose.prod.yml` — limits/ulimits/env per the table above.

Frontend (`OpenHW-studio-frontend`):
- `nginx.conf` — `upstream openhw_backend` with keepalive 64; plain-API
  locations use `Connection: ''`; WS/SSE locations unchanged.
- `nginx-main.conf` (new) + Dockerfile — `worker_connections 8192`,
  `worker_rlimit_nofile 65535`, `multi_accept on`.
