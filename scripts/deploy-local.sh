#!/usr/bin/env bash
# Deploys ParikshaHub on this machine and publishes it at a public URL through
# a Cloudflare quick tunnel (free, no account). Run from the repository root,
# in Git Bash on Windows or any POSIX shell:
#
#   bash scripts/deploy-local.sh            start (or restart) the demo
#   bash scripts/deploy-local.sh --fresh    also delete this project's data volumes first
#   bash scripts/deploy-local.sh --stop     stop everything (data is kept)
#
# Secrets: generated once into .env.deploy (git-ignored, never committed).
# APP_ENV=demo makes every service refuse to start with a dev-only key.
# The demo password for every role is published in the README on purpose.
set -euo pipefail
cd "$(dirname "$0")/.."

ENVF=.env.deploy
DC=(docker compose --env-file .env --env-file "$ENVF")
# --profile replaces COMPOSE_PROFILES rather than adding to it, so name both.
TDC=("${DC[@]}" --profile all --profile tunnel)

if [ "${1:-}" = "--stop" ]; then
  "${TDC[@]}" down
  exit 0
fi

docker info >/dev/null 2>&1 || { echo "Docker is not running: start Docker Desktop and try again."; exit 1; }

rand() { head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32; }
KEYS="SESSION_KEY CONTROL_TOKEN GATEWAY_WEBHOOK_KEY QR_SIGNING_KEY HUB_KEY RABBIT_PASS MINIO_PASS PG_SUPERUSER_PASS
  PG_PASS_APPLICATIONS PG_PASS_PAYMENTS PG_PASS_ALLOCATION PG_PASS_ADMIT_CARDS PG_PASS_SCANNING PG_PASS_SCORING
  PG_PASS_RESULTS PG_PASS_NOTIFICATIONS PG_PASS_AUDIT VENDOR_KEY_SMS VENDOR_KEY_WHATSAPP DEPT_KEY_D01
  DEPT_KEY_D02 DEPT_KEY_D03 DEPT_KEY_D04"
if [ ! -f "$ENVF" ]; then
  echo "Creating $ENVF with new random secrets"
  { echo "APP_ENV=demo"; echo "DEMO_RESET_ENABLED=true"; echo "DEMO_PASSWORD=pariksha-demo-2026"; } > "$ENVF"
fi
# A secret added in a later version is generated once and appended.
for k in $KEYS; do
  grep -q "^$k=" "$ENVF" || echo "$k=$(rand)" >> "$ENVF"
done

if [ "${1:-}" = "--fresh" ]; then
  echo "Deleting this project's containers and data volumes"
  "${TDC[@]}" down -v
fi

# init.sh creates the logins only when the Postgres volume is new, so a login added
# (or a password generated) later is made to match this file here, on every run.
echo "Making every service's database login match $ENVF"
"${DC[@]}" up -d --wait postgres
for svc in applications payments allocation admit_cards scanning scoring results notifications audit; do
  var="PG_PASS_$(echo "$svc" | tr '[:lower:]' '[:upper:]')"
  pass=$(grep "^$var=" "$ENVF" | cut -d= -f2-)
  psql() { "${DC[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d postgres -tA "$@"; }
  psql -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$svc') THEN CREATE ROLE $svc LOGIN CONNECTION LIMIT 30; END IF; END \$\$;" >/dev/null
  psql -c "ALTER ROLE $svc PASSWORD '$pass';" >/dev/null
  if [ "$(psql -c "SELECT 1 FROM pg_database WHERE datname = '$svc'")" != "1" ]; then
    psql -c "CREATE DATABASE $svc OWNER $svc;" >/dev/null
    psql -c "REVOKE ALL ON DATABASE $svc FROM PUBLIC; GRANT CONNECT ON DATABASE $svc TO $svc;" >/dev/null
  fi
done

echo "Building and starting the platform"
"${DC[@]}" up -d --build --wait

echo "Starting the tunnel"
"${TDC[@]}" up -d tunnel
url=""
for _ in $(seq 1 60); do
  url=$("${TDC[@]}" logs tunnel 2>&1 | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | tail -1 || true)
  [ -n "$url" ] && break
  sleep 2
done
[ -n "$url" ] || { echo "The tunnel did not report a URL; see: docker compose logs tunnel"; exit 1; }

# QR codes on admit cards point at the public check page, so card-worker needs the URL.
grep -v '^PUBLIC_URL=' "$ENVF" > "$ENVF.tmp" && mv "$ENVF.tmp" "$ENVF"
echo "PUBLIC_URL=$url" >> "$ENVF"
"${DC[@]}" up -d --wait card-worker

echo "Loading demo data (skipped if already present)"
# DEMO_SCALE (default 9000) sets how many candidates; a slow machine may want fewer.
# DEMO_RESET=1 empties the platform first (for example after a demo load that stopped halfway).
"${DC[@]}" run --rm runner seed-demo --scale "${DEMO_SCALE:-9000}" ${DEMO_RESET:+--reset}

cat <<EOF

ParikshaHub is live at: $url
  Candidate login: SSRB260000001 / pariksha-demo-2026
  Staff logins (same password): controller, finance, scan-reviewer, subject-expert, helpdesk, department, reviewer
  The tunnel URL changes whenever the tunnel restarts; run this script again to see the new one.
EOF
