#!/usr/bin/env bash
set -euo pipefail

# A manual deploy ships only what the deploy branch holds (argus-config#519, #600).
bash "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/scripts/require-deploy-checkout.sh"

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
DEST_DIR="${HOME}/.argus/agent-engine"
SERVER_HOST="${ARGUS_SERVER_HOST:-srvr@homelab}"
TARGET="${1:-local}"
SERVICE="agent-engine"
HEALTH_URL="http://localhost:${ARGUS_PORT:-3747}/health"
# The poll budget is ~10 s; tests shrink it.
HEALTH_ATTEMPTS="${ARGUS_HEALTH_ATTEMPTS:-10}"
HEALTH_INTERVAL="${ARGUS_HEALTH_INTERVAL:-1}"

step() { echo; echo "▶ $*"; }
ok()   { echo "  ✓ $*"; }
fail() { echo; echo "✗ $*" >&2; exit 1; }

# A tailscale serve route to the engine forwards the caller's Host header. The
# Host guard refuses any name not in ARGUS_ALLOWED_HOSTS, and the 127.0.0.1
# health check would still pass, so a restart would ship a green deploy that
# 403s every proxied request.
# The service loads ~/.argus/agent-engine/.env (EnvironmentFile), so a value there
# counts as much as one in this shell. Only the presence of a value is ever
# reported; the value itself is never printed.
engine_env_allowed_hosts() {
  local env_file="${DEST_DIR}/.env"
  [[ -f "${env_file}" ]] || return 0
  sed -n 's/^[[:space:]]*\(export[[:space:]]\+\)\?ARGUS_ALLOWED_HOSTS=//p' "${env_file}" \
    | tail -n 1 | tr -d "\"' \t\r"
}

allowed_hosts_configured() {
  [[ -n "${ARGUS_ALLOWED_HOSTS:-}" || -n "$(engine_env_allowed_hosts)" ]]
}

proxied_without_allowed_hosts() {
  local serve_status
  serve_status="$(tailscale serve status 2>/dev/null || true)"
  [[ "${serve_status}" =~ proxy\ https?://(127\.0\.0\.1|localhost):${ARGUS_PORT:-3747}([^0-9]|$) ]] || return 1
  ! allowed_hosts_configured
}

case "$TARGET" in
  local)
    # Runs before anything is built or replaced (#442). A server deploy calls
    # this script with ARGUS_DEPLOY_NO_RESTART set and restarts the remote unit
    # itself, so the check is skipped there.
    if [[ -z "${ARGUS_DEPLOY_NO_RESTART:-}" ]] && proxied_without_allowed_hosts; then
      fail "a tailscale serve route proxies to the engine, but ARGUS_ALLOWED_HOSTS is unset in this shell and in ${DEST_DIR}/.env: the Host guard would 403 every proxied request. Set ARGUS_ALLOWED_HOSTS to the proxied host name in ${DEST_DIR}/.env (see apps/agent-engine/README.md) and deploy again. Nothing was built or restarted."
    fi

    step "[1/5] Checking prerequisites (local)"
    command -v node &>/dev/null && ok "node found ($(node --version))"   || fail "node not found"
    command -v pnpm &>/dev/null && ok "pnpm found ($(pnpm --version))"  || fail "pnpm not found"

    step "[2/5] Building"
    cd "${SRC_DIR}"
    pnpm run build
    ok "dist/ built"

    step "[3/5] Syncing dist/ → ${DEST_DIR}/dist/"
    mkdir -p "${DEST_DIR}/dist"
    rsync -a --delete --out-format="  → %n" "${SRC_DIR}/dist/" "${DEST_DIR}/dist/"
    ok "dist/ synced"

    # The runtime is production-only: devDependencies (vitest, and through it vite)
    # are stripped here, so the runtime install never resolves them (argus#441).
    node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));delete p.devDependencies;fs.writeFileSync(process.argv[2],JSON.stringify(p,null,2)+'\n')" "${SRC_DIR}/package.json" "${DEST_DIR}/package.json"
    ok "package.json copied (devDependencies stripped)"

    step "[4/5] Installing production dependencies in ${DEST_DIR}/"
    cd "${DEST_DIR}"
    # The runtime pnpm-workspace.yaml is rewritten every deploy, never trusted.
    # A hand-edited or older copy can carry a malformed allowBuilds, and then
    # better-sqlite3's native binding is silently never built. onnxruntime-node
    # (the live-notes embedder) ships its CPU binaries in the package; its
    # postinstall only fetches CUDA ones, so it and protobufjs's are declined
    # explicitly, which pnpm needs to install without failing.
    cat > pnpm-workspace.yaml <<'WORKSPACE'
allowBuilds:
  better-sqlite3: true
  esbuild: true
  onnxruntime-node: false
  protobufjs: false
WORKSPACE
    ok "pnpm-workspace.yaml written (allowBuilds: better-sqlite3, esbuild; declined: onnxruntime-node, protobufjs)"
    # The runtime lockfile is only ever a by-product of the last install here —
    # the real one is the workspace lockfile, which is not copied — so it goes
    # stale against the copied package.json and can be outright broken. Drop it
    # and let pnpm resolve afresh.
    rm -f pnpm-lock.yaml
    # CI=true: no TTY prompt (an older node_modules layout otherwise aborts with
    # ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY). --no-frozen-lockfile: CI=true
    # makes pnpm frozen. Output stays visible and set -e fails the deploy on error.
    # argus#458: pnpm never removes what an earlier install (npm-era vite) left in
    # node_modules, so the install goes into a fresh staging folder instead. The
    # live node_modules is replaced only after the staging install has passed the
    # leftover check and the binding smoke test. A failed install leaves it running.
    STAGING_DIR="${DEST_DIR}/.install-staging"
    rm -rf "${STAGING_DIR}"
    mkdir -p "${STAGING_DIR}"
    cp package.json pnpm-workspace.yaml "${STAGING_DIR}/"
    cd "${STAGING_DIR}"
    CI=true pnpm install --prod --no-frozen-lockfile --config.confirmModulesPurge=false
    ok "dependencies installed to staging"

    # Opening an in-memory database loads the native binding, which a bare
    # require('better-sqlite3') does not.
    node -e "new (require('better-sqlite3'))(':memory:').close()" \
      || fail "better-sqlite3 failed to load in staging ${STAGING_DIR} — native binding not built"
    ok "better-sqlite3 loads"

    node "${SRC_DIR}/scripts/check-runtime-modules.mjs" "${STAGING_DIR}/node_modules" "${STAGING_DIR}/package.json" \
      || fail "staging install in ${STAGING_DIR} holds packages outside the production dependencies — live node_modules left unchanged"
    ok "staging node_modules holds only declared production dependencies"

    cd "${DEST_DIR}"
    rm -rf node_modules.previous
    if [[ -e node_modules ]]; then mv node_modules node_modules.previous; fi
    mv "${STAGING_DIR}/node_modules" node_modules
    rm -rf node_modules.previous "${STAGING_DIR}"
    ok "live node_modules swapped for the staging install"

    # `server` mode calls this script for the build and restarts the remote unit
    # itself; restarting this machine's unit as well would be a stray side effect.
    if [[ -n "${ARGUS_DEPLOY_NO_RESTART:-}" ]]; then
      RESULT="Deploy complete — runtime built (restart skipped: server deploy)"
    else
      step "[5/5] Restarting ${SERVICE}"
      # Without a restart the old process keeps serving the old code (#802).
      if command -v systemctl &>/dev/null && systemctl --user cat "${SERVICE}" &>/dev/null; then
        systemctl --user restart "${SERVICE}" || fail "systemctl --user restart ${SERVICE} failed — restart failed, old code may still be serving"
        ok "${SERVICE} restarted"
        healthy=""
        for ((attempt = 1; attempt <= HEALTH_ATTEMPTS; attempt++)); do
          if curl -sf "${HEALTH_URL}" >/dev/null; then healthy=1; break; fi
          sleep "${HEALTH_INTERVAL}"
        done
        [[ -n "${healthy}" ]] || fail "${SERVICE} restarted but did not answer /health at ${HEALTH_URL} after ${HEALTH_ATTEMPTS} attempts — check: journalctl --user -u ${SERVICE} -n 50"
        ok "${HEALTH_URL} answers"
        RESULT="Deploy complete — agent-engine restarted and healthy"
      else
        echo "  ⚠ ${SERVICE} unit not installed — nothing restarted."
        echo "    Install it once with: bash ${SRC_DIR}/systemd/install-agent-engine.sh"
        RESULT="Deploy complete — runtime synced, service NOT restarted"
      fi
    fi

    echo
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "  ${RESULT}"
    echo "  Runtime: ${DEST_DIR}"
    [[ "${RESULT}" == *"NOT restarted"* ]] && echo "  Start: node ${DEST_DIR}/dist/server/http.js"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    ;;

  server)
    REMOTE_DEST="~/.argus/agent-engine"

    step "[1/3] Checking prerequisites (server deploy)"
    command -v ssh  &>/dev/null && ok "ssh found"  || fail "ssh not found"
    command -v rsync &>/dev/null && ok "rsync found" || fail "rsync not found"

    step "[2/3] Building + syncing local runtime → ${SERVER_HOST}:${REMOTE_DEST}/"
    ARGUS_DEPLOY_NO_RESTART=1 "$0" local
    ssh "${SERVER_HOST}" "mkdir -p ${REMOTE_DEST}"
    rsync -az --delete --out-format="  → %n" \
      --exclude='.env' \
      --exclude='pnpm-workspace.yaml' \
      --exclude='*.db' \
      --exclude='*.db-wal' \
      --exclude='*.db-shm' \
      "${DEST_DIR}/" "${SERVER_HOST}:${REMOTE_DEST}/"
    ok "runtime synced"

    step "[3/3] Restarting service"
    ssh "${SERVER_HOST}" 'systemctl --user restart agent-engine'
    ok "agent-engine restarted"

    echo
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "  Server deploy complete — agent-engine on ${SERVER_HOST}"
    echo "  Port 3747 (Tailscale-only)"
    echo "  Set ARGUS_SERVER_HOST to override target (default: srvr@homelab)"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    ;;

  *)
    echo "Usage: $0 [local|server]"
    echo "  local  (default) — rsync dist to ~/.argus/agent-engine, restart the agent-engine user unit if installed"
    echo "  server           — build locally, rsync runtime to ${SERVER_HOST}, systemctl --user restart agent-engine"
    exit 1
    ;;
esac
