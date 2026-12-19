#!/bin/sh
# Runs once, when the Postgres volume is first created.
# One database and one login role per service. Each role may connect only to
# its own database, so no service can read another service's data.
set -e
for svc in applications payments allocation admit_cards scanning scoring results notifications audit; do
  var="PG_PASS_$(echo "$svc" | tr '[:lower:]' '[:upper:]')"
  pass=$(printenv "$var" || true)
  [ -z "$pass" ] && pass="dev-only-$svc"
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
CREATE ROLE $svc LOGIN PASSWORD '$pass' CONNECTION LIMIT 30;
CREATE DATABASE $svc OWNER $svc;
REVOKE ALL ON DATABASE $svc FROM PUBLIC;
GRANT CONNECT ON DATABASE $svc TO $svc;
SQL
done
