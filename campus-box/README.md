# OpenHW Campus Box

Self-contained school LAN distribution for **OpenHW Studio**. Runs a local backend, compiler worker (with shared `ccache` + toolchains), unified LAN gateway (`openhw-gw`), MongoDB, and Caddy LAN HTTPS reverse proxy (`https://openhw.local`) while keeping student/teacher authentication anchored in OpenHW Cloud.

---

## Option A — Docker Compose Bundle (1-Command Lab Server)

Best for Linux lab servers, mini-PCs, and IT-managed machines with Docker Engine + Docker Compose v2.

```bash
cd openhw-studio-backend/campus-box

# 1. Generate .env + projector-join.html + QR code (or copy .env.example to .env)
node setup-wizard.mjs

# 2. Start the full stack (MongoDB, Backend, Compiler Worker, Gateway, Caddy)
docker compose up -d

# 3. Optional: if the host does not run avahi-daemon, start the mDNS container
docker compose --profile mdns up -d
```

Verify health:

```bash
curl -k https://openhw.local/api/health
# or: curl http://localhost:5000/api/health
```

### Services & Ports

| Service | Port | Purpose |
| --- | --- | --- |
| `caddy` | `80`, `443` | LAN HTTPS (`openhw.local`, `tls internal`), serves frontend `dist/`, proxies `/api/*`, `/auth/*`, `/gw/*` |
| `backend` | `5000` | Express API + offline Cloud JWT verification (`CAMPUS_MODE=true`) |
| `compiler-worker` | `5001` | `arduino-cli` + Pico SDK + shared `campus_ccache_data` & `campus_toolchain_data` volumes |
| `openhw-gw` | `5030` | Unified LAN gateway for virtual networking |
| `mongodb` | `127.0.0.1:27017` | Loopback-only MongoDB |
| `avahi` *(profile `mdns`)* | host UDP `5353` | Advertises `openhw.local` on the classroom LAN |

---

## Option B — One-Click / Guided Installer (Teachers & Non-Technical IT)

### Ubuntu / Debian / Raspberry Pi OS / macOS

```bash
cd openhw-studio-backend/campus-box
./install-campus.sh
```

What it does:
1. Checks Node.js 18+ and Docker Compose (falls back to native Node mode if Docker is not installed).
2. On Linux, optionally installs `avahi-daemon` and `/etc/avahi/services/openhw.service` for `openhw.local`.
3. Runs `setup-wizard.mjs` to auto-detect your LAN IP, prompt for a pairing code / Cloud public key (or Offline Demo Mode), write `.env` safely (`0600` + backup), print a terminal QR code, and generate `projector-join.html`.
4. Optionally installs `systemd/openhw-campus.service` so the Campus Box auto-starts on boot.

### Windows (PowerShell)

```powershell
cd openhw-studio-backend\campus-box
.\install-campus.ps1
```

Non-interactive / demo example:

```powershell
.\install-campus.ps1 -NonInteractive -Demo -LanIp 192.168.1.50
```

---

## Hardware Requirements

| Tier | Recommended Hardware | Concurrent Students | Notes |
| --- | --- | --- | --- |
| **Compact / Pi** | Raspberry Pi 5 (8 GB RAM) + NVMe/SSD | 15–25 | Use `COMPILE_JOBS=2`; avoid SD cards for heavy compile workloads |
| **Standard Lab** | x86_64 Mini-PC (Intel N100 / i3, 8–16 GB RAM, 128 GB+ SSD) | 30–60 | Fast `ccache` warmups and smooth multi-board compiles |

---

## Syncing Grades & Submissions to Cloud (`sync-to-cloud.mjs`)

When internet is restored, export/push cached classroom grades and submissions back to OpenHW Cloud.

`sync-to-cloud.mjs` is **dry-run safe by default**:

```bash
# Preview pending records and batch count (no network writes)
node sync-to-cloud.mjs --input ./data/campus-sync-queue.json

# Actually push batches to OpenHW Cloud
node sync-to-cloud.mjs --input ./data/campus-sync-queue.json \
  --cloud-url https://openhw-studio.fossee.in \
  --token "$CAMPUS_SYNC_TOKEN" \
  --apply
```

Successfully synced record IDs are persisted atomically in `campus-sync-state.json` so re-runs are idempotent.

---

## Troubleshooting

- **`openhw.local` does not resolve on student laptops:**
  - Some school Wi-Fi networks enable AP/client isolation or block multicast UDP `5353`. Have students use the direct LAN IP join URL from `projector-join.html` (`http://<LAN_IP>:5000?campus=...`), or create a local DNS A record on the school router.
- **Browser warns about self-signed certificate on `https://openhw.local`:**
  - Caddy uses `tls internal` for `.local` domains. Either accept the local certificate once, distribute Caddy's root CA (`campus_caddy_data` volume) via MDM/GPO, or use the plain HTTP LAN fallback (`http://<LAN_IP>`).
- **Port `80` or `443` already in use:**
  - Set `CAMPUS_HTTP_PORT=8080` and `CAMPUS_HTTPS_PORT=8443` in `.env` before running `docker compose up -d`.
- **Slow first compile:**
  - The first compile for a board family populates `campus_ccache_data`. Subsequent compiles across all students reuse the shared cache.
