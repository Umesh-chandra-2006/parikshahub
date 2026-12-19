#!/usr/bin/env bash
# On a CI failure: container states and recent logs, also as annotations
# (readable on the run page without logging in).
docker compose ps -a
docker compose logs --tail 150
docker ps -a --format '{{.Names}} {{.Status}}' | grep -v ' Up .*(healthy)' | while read -r name rest; do
  msg=$(docker logs --tail 25 "$name" 2>&1 | tr -d '\r' | sed 's/%/%25/g' | tr '\n' '|' | tail -c 3000)
  echo "::error::$name [$rest] $msg"
done
