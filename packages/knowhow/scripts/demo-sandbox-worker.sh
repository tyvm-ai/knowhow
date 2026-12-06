#!/usr/bin/env bash
# Demo + verification for `knowhow worker --sandbox` hardening (needs Docker and a built package: npm run build).
#
#   scripts/demo-sandbox-worker.sh [--backend dev|local|none] [--keep] [--skip-build]
#
#   --backend dev    (default) https://api.dev.knowhow.tyvm.ai, JWT from $KNOWHOW_JWT or ~/dev/knowhow-web/scripts/jwt.sh dev
#   --backend local  http://localhost:4000 (JWT as above)
#   --backend none   no backend: fake JWT, unreachable URL; only checks that the worker process starts
#   --skip-build     reuse the existing knowhow-worker image
#   --keep           keep the module-cache volume this run created (default: remove it; pre-existing caches are never touched)
#
# Uses a throw-away HOME with a fixture ~/.knowhow (canary keys/secrets dirs, node-pty module, env://DEMO_SECRET)
# so your real vault and keys are never touched. Boots the sandbox container twice and compares boot times.
set -uo pipefail

BACKEND=dev; KEEP=0; SKIP_BUILD=0
while [ $# -gt 0 ]; do
  case "$1" in
    --backend) BACKEND="$2"; shift ;;
    --keep) KEEP=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    -h|--help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

PKG="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$PKG/ts_build/src/services/DockerService.js" ] || { echo "run 'npm run build' in $PKG first" >&2; exit 2; }
docker info >/dev/null 2>&1 || { echo "docker is not running" >&2; exit 2; }

case "$BACKEND" in
  dev) API_URL="https://api.dev.knowhow.tyvm.ai" ;;
  local) API_URL="http://localhost:4000" ;;
  none) API_URL="http://127.0.0.1:9" ;;
  *) echo "bad --backend $BACKEND" >&2; exit 2 ;;
esac
JWT="${KNOWHOW_JWT:-}"
if [ "$BACKEND" = none ]; then JWT="fake.jwt.token"
elif [ -z "$JWT" ]; then JWT="$("$HOME/dev/knowhow-web/scripts/jwt.sh" "$BACKEND" 2>/dev/null)" || { echo "no JWT: set KNOWHOW_JWT or log in (jwt.sh $BACKEND)" >&2; exit 2; }; fi

TMP="$(mktemp -d)"; FHOME="$TMP/home"; WS="$TMP/ws"; KH="$FHOME/.knowhow"
mkdir -p "$KH/keys" "$KH/keystores" "$KH/secrets" "$KH/prompts" "$WS"
echo "CANARY-PRIVATE-KEY" > "$KH/keys/id_ed25519"; echo "CANARY" > "$KH/secrets/vault.enc"
cat > "$KH/package.json" <<'EOF'
{"name":"knowhow-demo-modules-RUNID","private":true,"dependencies":{"node-pty":"1.1.0"}}
EOF
echo '{"worker":{"secrets":["env://DEMO_SECRET", {"ref":"env://DEMO_OTHER","env":"RENAMED_SECRET"}]}}' > "$KH/knowhow.json"
echo "demo prompt" > "$KH/prompts/demo.mdx"
# the worker reads <workspace>/.knowhow/knowhow.json (inside the container: /workspace/.knowhow)
mkdir -p "$WS/.knowhow"; echo '{"worker":{"allowedTools":["textSearch"]}}' > "$WS/.knowhow/knowhow.json"
sed -i.bak "s/RUNID/$$-$(date +%s)/" "$KH/package.json" && rm -f "$KH/package.json.bak"   # unique per run => fresh cache key => truly cold boot 1
VOLS_BEFORE="$(docker volume ls -q --filter name=knowhow-modules- | sort)"
(cd "$KH" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund >/dev/null 2>&1) \
  || { echo "could not generate package-lock.json (network?)" >&2; exit 2; }

export DEMO_SECRET="demo-secret-value-$$" DEMO_OTHER="other-secret-$$"
PASS=0; FAIL=0; RESULTS=()
check() { # name, ok(0/1), detail
  if [ "$2" = 0 ]; then PASS=$((PASS+1)); RESULTS+=("PASS  $1 ${3:-}"); else FAIL=$((FAIL+1)); RESULTS+=("FAIL  $1 ${3:-}"); fi
}
now_ms() { node -e 'console.log(Date.now())'; }
CONTAINER=""
cleanup() {
  [ -n "$CONTAINER" ] && docker rm -f "$CONTAINER" >/dev/null 2>&1
  # remove only the module-cache volume(s) this run created (never pre-existing caches), unless --keep
  if [ "$KEEP" != 1 ]; then
    comm -13 <(echo "$VOLS_BEFORE") <(docker volume ls -q --filter name=knowhow-modules- | sort) | while read -r v; do [ -n "$v" ] && docker volume rm "$v" >/dev/null 2>&1; done
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

# Drive DockerService exactly as `knowhow worker --sandbox` does, but with the fixture HOME/workspace.
driver() {
  (cd "$WS" && HOME="$FHOME" KNOWHOW_JWT="$JWT" API_URL="$API_URL" PKG="$PKG" SKIP_BUILD_IMG="$1" node -e '
    const { DockerService } = require(process.env.PKG + "/ts_build/src/services/DockerService");
    const fs = require("fs");
    (async () => {
      const d = new DockerService();
      const config = JSON.parse(fs.readFileSync(process.env.HOME + "/.knowhow/knowhow.json", "utf8"));
      if (process.env.SKIP_BUILD_IMG === "build-only") { await d.buildWorkerImage(); return; }
      const id = await d.runWorkerContainer({ workspaceDir: process.cwd(), jwt: process.env.KNOWHOW_JWT,
        apiUrl: process.env.API_URL, config, acceptRemoteControl: true });
      console.log("CONTAINER_ID=" + id);
    })().catch((e) => { console.error("DRIVER_ERROR", e.message); process.exit(1); });
  ')
}


# The fake HOME must not hide the real docker CLI config / contexts
export DOCKER_CONFIG="${DOCKER_CONFIG:-$HOME/.docker}"

CNAME() { docker ps -a --filter name=knowhow-worker- --format '{{.Names}}' | head -1; }

# boot <label> <skip-image-build>: starts the container, waits for the worker marker, records boot ms in BOOT_MS
boot() {
  local label="$1" t0 t1 out
  t0=$(now_ms)
  out="$(driver "$2" 2>&1)" || { echo "$out" | tail -20; check "$label: container starts" 1 "driver failed"; return 1; }
  CONTAINER="$(echo "$out" | sed -n 's/^CONTAINER_ID=//p' | tail -1)"
  [ -n "$CONTAINER" ] || { echo "$out" | tail -20; check "$label: container starts" 1; return 1; }
  # worker marker: connected to the backend, or (no backend) the worker process is running
  local want='Worker WebSocket connected' deadline=$(( $(date +%s) + 600 ))
  [ "$BACKEND" = none ] && want='\[sandbox\] starting worker'
  while [ "$(date +%s)" -lt "$deadline" ]; do
    docker logs "$CONTAINER" 2>&1 | grep -q "$want" && break
    [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" = true ] || { echo "container exited:"; docker logs "$CONTAINER" 2>&1 | tail -30; check "$label: worker starts" 1 "container exited"; return 1; }
    sleep 0.5
  done
  t1=$(now_ms); BOOT_MS=$(( t1 - t0 ))
  check "$label: worker starts/connects" 0 "(${BOOT_MS} ms from docker run)"
  return 0
}

D() { docker exec "$CONTAINER" "$@"; }

BUILD_MS=0
if [ "$SKIP_BUILD" != 1 ]; then
  echo "== Building worker image =="
  tb=$(now_ms); driver build-only >"$TMP/build.log" 2>&1 || { tail -30 "$TMP/build.log"; echo "image build failed" >&2; exit 1; }
  BUILD_MS=$(( $(now_ms) - tb )); echo "image built in ${BUILD_MS} ms"
fi
echo "== Boot 1 (cold: empty module volume -> npm ci) =="
boot "boot1" 1 || { printf '%s\n' "${RESULTS[@]}"; exit 1; }
BOOT1_MS=$BOOT_MS
LOGS1="$(docker logs "$CONTAINER" 2>&1)"
echo "$LOGS1" | grep '^\[sandbox\]'
echo "$LOGS1" | grep -q '^\[sandbox\] modules: installed in' ; check "boot1: modules installed into the volume" $? \
  "$(echo "$LOGS1" | grep -o 'installed in [0-9]*s' | head -1)"

echo "== Isolation checks in container =="
D sh -c 'test ! -e /root/.knowhow/keys && test ! -e /root/.knowhow/keystores && test ! -e /root/.knowhow/secrets'; check "keys/, keystores/, secrets/ absent" $?
D sh -c 'grep -rq CANARY /root/.knowhow 2>/dev/null'; [ $? -ne 0 ]; check "no canary key/vault content anywhere under /root/.knowhow" $?
D sh -c 'echo x >> /root/.knowhow/knowhow.json' 2>/dev/null; [ $? -ne 0 ]; check "write to /root/.knowhow/knowhow.json fails (read-only)" $?
D sh -c 'echo x > /root/.knowhow/package.json' 2>/dev/null; [ $? -ne 0 ]; check "write to /root/.knowhow/package.json fails (read-only)" $?
D test -f /root/.knowhow/prompts/demo.mdx; check "prompts/ mounted (read-only subset present)" $?
D node -e 'const p=require("/root/.knowhow/node_modules/node-pty"); const t=p.spawn("echo",["pty-ok"],{}); let o=""; t.onData(d=>o+=d); t.onExit(()=>{process.exit(o.includes("pty-ok")?0:1)})'; check "native addon node-pty loads and spawns a pty" $?
D sh -c "[ \"\$DEMO_SECRET\" = \"$DEMO_SECRET\" ] && [ \"\$RENAMED_SECRET\" = \"$DEMO_OTHER\" ]"; check "worker.secrets present as env (incl. renamed)" $?
D sh -c 'test -z "${KNOWHOW_VAULT_PASSPHRASE:-}"'; check "KNOWHOW_VAULT_PASSPHRASE absent" $?
docker inspect "$CONTAINER" --format '{{json .Config.Cmd}} {{json .Args}} {{json .HostConfig.Binds}}' | grep -q "$DEMO_SECRET"; [ $? -ne 0 ]; check "secret value not in container Cmd/Args/Binds (docker inspect)" $?
ps -ax -o command | grep -F "$DEMO_SECRET" | grep -v grep >/dev/null; [ $? -ne 0 ]; check "secret value not in host process argv" $?
D sh -c 'cat /proc/1/status | grep -q "CapEff:.*0000000000"' ; true

echo "== Stop, then Boot 2 (module volume warm) =="
docker rm -f "$CONTAINER" >/dev/null; CONTAINER=""
boot "boot2" 1 || { printf '%s\n' "${RESULTS[@]}"; exit 1; }
BOOT2_MS=$BOOT_MS
LOGS2="$(docker logs "$CONTAINER" 2>&1)"
echo "$LOGS2" | grep '^\[sandbox\]'
echo "$LOGS2" | grep -q '^\[sandbox\] modules: cache hit'; check "boot2: module cache HIT" $?
echo "$LOGS2" | grep -q 'npm \(ci\|install\)\|added [0-9]* packages'; [ $? -ne 0 ]; check "boot2: no npm install ran" $?
D node -e 'require("/root/.knowhow/node_modules/node-pty")'; check "boot2: native addon still loads from the cached volume" $?

echo
echo "================ SUMMARY ================"
printf '%s\n' "${RESULTS[@]}"
echo -e "image build (once):                           ${BUILD_MS} ms\nboot 1 (cold module volume, npm ci):          ${BOOT1_MS} ms"
echo "boot 2 (cached module volume):                ${BOOT2_MS} ms"
echo "pass=$PASS fail=$FAIL (backend=$BACKEND)"
[ "$FAIL" = 0 ]
