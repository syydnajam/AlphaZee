# AlphaZee CI/CD Troubleshooting Guide

A practical, step-by-step handbook for tracing, diagnosing, and fixing any failure in the AlphaZee CI/CD pipeline (`.github/workflows/ci.yml`, `.github/workflows/release.yml`, and `.github/workflows/rollback.yml`).

---

## 1. How the Pipeline Flows (At a Glance)

Every push to `main` runs through these stages in order:

```text
push to main
  ├── frontend     (npm test, vite build)
  ├── backend      (pytest against isolated PostgreSQL)
  ├── operations   (ops unit tests, workflow policy check, actionlint/shellcheck)
  └── packaging    (Docker builds, Trivy CVE scan, Compose preflight, rolling rehearsal, browser & HTTPS smoke)
        │
        ▼ (all 4 must pass)
   ci-required
        │
        ▼ (only on push to main when PRODUCTION_DEPLOY_ENABLED == 'true')
  release / publish  (build & re-validate images, push SHA-pinned digests to GHCR)
        │
        ▼
  release / deploy   (SSH/Azure VM run: backup DB+media, migrate, swap containers, verify health)
```

---

## 2. The 60-Second Triage Checklist

When a run turns red on GitHub Actions:

1. **Identify which job failed** (`frontend`, `backend`, `operations`, `packaging`, `release / publish`, or `release / deploy`).
2. **Open the exact red step** inside that job (don't read from the top—jump straight to the `✖` step).
3. **Read the last 20 lines of that step's log** (the root error is almost always in the final 5–15 lines).
4. **Check if it's a code issue, a cache/CI issue, or an Azure VM issue** using the quick-lookup table below.

### Quick Lookup: Which Job Failed?

| Failed Job | What It Means | Reproduce Locally |
| :--- | :--- | :--- |
| **`frontend`** | JS/JSX unit test or Vite build failed | `cd frontend && npm test && npm run build` |
| **`backend`** | Python/API/DB test failed | `backend/.venv/bin/python backend/scripts/run_isolated_verification.py -q` |
| **`operations`** | `ops/tests`, `check_workflows.py`, or `actionlint`/`shellcheck` failed | See [Section 5](#5-operations-job-failures) |
| **`packaging`** | Docker build, Trivy CVE scan, Compose preflight, rolling test, or browser smoke failed | See [Section 6](#6-packaging--release--publish-failures) |
| **`release / publish`** | Final image validation or GHCR push failed | See [Section 6](#6-packaging--release--publish-failures) |
| **`release / deploy`** | Azure VM prerequisites, backup, migration, or container health check failed | See [Section 7](#7-release--deploy-azure-vm-failures) |

---

## 3. Useful Commands to Trace Any Run Quickly

### Check workflow run & failed step from your terminal
Replace `<COMMIT_SHA>` or `<RUN_ID>` with the failing run:

```bash
python3 -c "
import json, urllib.request
run_id = '<RUN_ID>'
url = f'https://api.github.com/repos/syednajam01/AlphaZee/actions/runs/{run_id}/jobs?per_page=30'
req = urllib.request.Request(url, headers={'Accept': 'application/vnd.github+json', 'User-Agent': 'trace'})
for j in json.load(urllib.request.urlopen(req))['jobs']:
    print(j['name'], '->', j['conclusion'])
    if j['conclusion'] == 'failure':
        for s in j['steps']:
            if s['conclusion'] not in ('success', 'skipped', None):
                print('   FAILED STEP:', s['number'], s['name'])
"
```

### Check what is currently live on all 3 domains
```bash
curl -sS https://admin.alphazee.tech/api/v1/release
curl -sSI https://alphazee.tech/ | head -n 5
curl -sSI https://admin.alphazee.tech/ | head -n 5
curl -sSI https://vendor.alphazee.tech/ | head -n 5
```

---

## 4. `frontend` & `backend` Job Failures

### `frontend` failed
- **Common causes:**
  - A test using the lightweight DOM mock (like `frontend/tests/owner-catalog.test.js`) called a browser-only method such as `.closest()` without guarding `typeof el?.closest === 'function'`.
  - A component change removed an input/selector that a unit test still asserts on (e.g., removing `hero_order` from the product form while a test still fills it).
- **Fix:** Run `cd frontend && npm test && npm run build` locally, fix the failing assertion or missing guard, and re-run.

### `backend` failed
- **Common causes:**
  - Local/CI DB test isolation error, missing import, or schema/response mismatch.
  - Remember: always run backend tests using the isolated verifier (never against your development DB):
    ```bash
    docker compose --env-file .env.docker.local up -d --wait db
    backend/.venv/bin/python backend/scripts/run_isolated_verification.py backend/tests/<failing_test>.py -q
    ```

---

## 5. `operations` Job Failures

### Scenario A: `Validate workflow schema and shell expressions` (`actionlint` / `shellcheck`)
- **Real example from this project:** Adding `for i in $(seq 1 20); do ...` in `ci.yml` failed `shellcheck` with `SC2034: i appears unused`.
- **How to trace locally:**
  ```bash
  docker run --rm -v "$PWD:/repo:ro" -w /repo rhysd/actionlint@sha256:887a259a5a534f3c4f36cb02dca341673c6089431057242cdc931e9f133147e9 -color
  ```
- **Fix:** Replace unused loop variables with `_` (`for _ in $(seq 1 20)`), quote variables properly (`"$VAR"`), and ensure any GitHub Action `uses:` line is pinned to a full 40-char commit SHA (required by `ops/check_workflows.py`).

### Scenario B: `ops/tests` or `check_workflows.py` failed
- **How to trace locally:**
  ```bash
  python3 ops/check_workflows.py
  python3 -m unittest discover -s ops/tests -p 'test_*.py' -v
  ```

---

## 6. `packaging` & `release / publish` Failures

### Scenario A: Trivy Vulnerability Scan (`Scan the production images for known advisories`)
- **Error:** `Fixable high or critical image advisories found` (from `ops/scan_release_images.py`).
- **Real example from this project:** `alphazee-ci-api` failed on `libc6` (`2.41-12+deb13u5` → `fixed in 2.41-12+deb13u6`) and `libdbus-1-3` even though `backend/Dockerfile` already had `RUN apt-get update && apt-get upgrade -y`.
- **Why it happened:** GitHub Actions Buildx reused a stale cached `apt-get upgrade` layer (`cache-from: type=gha,scope=api`). **Note:** A `# comment` in a Dockerfile does **not** bust BuildKit's cache!
- **How to trace locally:**
  ```bash
  docker build --no-cache -t alphazee-ci-api ./backend
  docker build --no-cache --target production -t alphazee-ci-web ./frontend
  python3 ops/scan_release_images.py
  ```
- **Fix:**
  - For OS package CVEs (`libc6`, `openssl`, etc.), bump `ARG OS_PATCH_EPOCH=YYYY-MM-DD` (referenced inside `RUN : "${OS_PATCH_EPOCH}" && apt-get update ...`) in `backend/Dockerfile` (or `frontend/Dockerfile`) so BuildKit invalidates and refreshes the `apt-get upgrade` / `apk upgrade` layer.
  - For Python/Node package CVEs, bump the affected package in `backend/requirements.txt` or `frontend/package.json`.

### Scenario B: `Production preflight and Compose validation` (`ops/ci_packaging.py`)
- **Error:** `check_production_deployment.py` or `docker compose -f compose.prod.yml config --quiet` exited non-zero.
- **Common causes:**
  - `ALLOWED_ORIGINS` doesn't match `SITE_DOMAIN` + optional `ADMIN_DOMAIN` / `VENDOR_DOMAIN`.
  - A new required env var was added to `compose.prod.yml` without updating `ops/ci_packaging.py`, `ops/tests/integration_rolling.py`, or `ops/tests/integration_checkout_https.py`.
- **How to trace locally:**
  ```bash
  python3 ops/ci_packaging.py
  ```

### Scenario C: `Rehearse mixed upload traffic and release switching` (`ops/tests/integration_rolling.py`)
- **Real example from this project:** `compose.prod.yml` passed `ADMIN_DOMAIN=""` (empty string) to Caddy when `ADMIN_DOMAIN` wasn't set in the test `.env`. Caddy substituted `{$ADMIN_DOMAIN:http://admin.alphazee.invalid}` with `""`, producing an invalid empty server block `{ ... }`.
- **How to trace Caddyfile locally:**
  ```bash
  docker run --rm --entrypoint sh -v "$(pwd)/frontend/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11.9-alpine -ec '
    SITE_DOMAIN=:80 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
    SITE_DOMAIN=alphazee.tech ADMIN_DOMAIN=admin.alphazee.tech VENDOR_DOMAIN=vendor.alphazee.tech caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  '
  ```
- **Fix:** Ensure optional domain env vars in `compose.prod.yml` default to a non-empty `.invalid` placeholder (`${ADMIN_DOMAIN:-http://admin.alphazee.invalid}`), never `""`, and guard redirect expressions against that placeholder.

### Scenario D: `Validate the actual images that will be published` (`release / publish` step 9)
- **Real example from this project:** `packaging` passed, then `release / publish` failed on the exact same commit because `browser_smoke.cjs` ran immediately after `docker run -d ... alphazee-ci-web` before Caddy finished binding port `8080`.
- **Fix:** Ensure the readiness loop (`for _ in $(seq 1 20); do curl -sf http://127.0.0.1:8080/release.json >/dev/null && break; sleep 0.5; done`) stays in place before `browser_smoke.cjs`.

---

## 7. `release / deploy` (Azure VM) Failures

### Scenario A: Restore Proof Expired (> 30 Days)
- **Error:** `VM prerequisites incomplete: A demonstrated DB/media restore within 30 days is required`
- **Real example from this project:** `/etc/alphazee-restore-proof.json` was older than 30 days.
- **Never fabricate this file.** Run a genuine isolated restore check on the VM against the latest Azure Blob backup:
  1. Find the latest backup reference on the VM:
     ```bash
     ssh alphazee-prod 'sudo cat /var/lib/alphazee-cicd/backups/$(sudo ls -t /var/lib/alphazee-cicd/backups | head -n 1)/receipt.json'
     ```
  2. Copy `ops/deploy.py` & `ops/verify_restore.py` to `/tmp/` on the VM and run:
     ```bash
     scp ops/deploy.py ops/verify_restore.py alphazee-prod:/tmp/
     ssh alphazee-prod 'sudo python3 /tmp/verify_restore.py --backup-reference <REFERENCE_FROM_RECEIPT> --write-proof && rm -f /tmp/deploy.py /tmp/verify_restore.py'
     ```
  3. Re-run `release / deploy` on GitHub Actions.

### Scenario B: New Alembic Migration Blocked
- **Error:** `New migration requires an explicit reviewed backward-compatible head in ops/migration-policy.json`
- **Why:** `ops/deploy.py` blocks schema changes unless the new Alembic head is explicitly listed in `ops/migration-policy.json` (confirming it won't break the currently running API during rollout/rollback).
- **Fix:** Verify the migration is additive/backward-compatible, add the new head revision ID to `ops/migration-policy.json`, and push.

### Scenario C: Insufficient Disk Space on VM
- **Error:** `Insufficient disk space before image pull/backup (free: ...MB, required: 3072MB)`
- **How to check & clean safely on the VM:**
  ```bash
  ssh alphazee-prod 'df -h / && sudo docker system df'
  ssh alphazee-prod 'sudo docker image prune -a --force --filter "until=24h"'
  ```
  *(Never run `docker volume prune` — volumes hold PostgreSQL data and catalog media!)*

### Scenario D: HTTPS / TLS Error on a Subdomain (`curl: (35) tlsv1 alert internal error`)
- **Real example from this project:** DNS for `vendor.alphazee.tech` pointed to `20.207.196.210`, but Caddy returned a TLS alert because `VENDOR_DOMAIN=vendor.alphazee.tech` wasn't in `/home/azureuser/alphazee/.env.production` on the VM yet.
- **Fix checklist for any new subdomain:**
  1. Verify DNS resolves to `20.207.196.210`: `python3 -c "import socket; print(socket.gethostbyname('sub.alphazee.tech'))"`
  2. Verify `/home/azureuser/alphazee/.env.production` on the VM has `SUB_DOMAIN=sub.alphazee.tech`.
  3. Verify `api` and `web` were recreated/deployed after editing `.env.production` (so `ALLOWED_ORIGINS` and Caddyfile both include the new domain).

### Scenario E: SSH Connection Timed Out (`port 22: Connection timed out`)
- **Why:** Your ISP rotated your dynamic home/office IP, or Azure Just-in-Time (JIT) access closed port 22.
- **Fix:** In **Azure Portal → `alphazee-staging` → `alphazee-vm` → Networking → Network settings**, allow port `22` from your current IP (check with `curl -s https://api.ipify.org`) or disable JIT / configure an always-on NSG rule / Tailscale.

---

## 8. Emergency Rollback

If a bad release is live and needs immediate rollback:
- **Via GitHub Actions:** Go to **Actions → Rollback production release** (`.github/workflows/rollback.yml`) → **Run workflow**.
- **Via SSH on the VM:**
  ```bash
  ssh alphazee-prod 'sudo python3 /var/lib/alphazee-cicd/runner.py rollback'
  ```
  *(Note: Rollback only succeeds if the database schema is still compatible with the previous release per `backward_compatible_heads`.)*
