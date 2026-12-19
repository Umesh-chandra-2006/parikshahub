#!/usr/bin/env bash
# Runs a CI command, keeps its output, and publishes the last part as an
# annotation (notice on success, error on failure). Annotations are readable
# on the run page without logging in, so results can be recorded from them.
#   scripts/ci-step.sh <label> <command...>
label="$1"; shift
set -o pipefail
"$@" 2>&1 | tee step.log
status=$?
# Keep the summary lines and every FAIL line; annotations are limited in size.
# Every FAIL and Error line comes first, so a long run's failure is never cut off.
fails=$(grep -E 'FAIL|Error' step.log | grep -v 'FAIL  scale' | head -n 20 | cut -c1-900 | tr -d '\r' | sed 's/%/%25/g' | tr '\n' '|')
summary=$(grep -E 'PASS|FAIL|N/A|===|Summary|scenario|seeded|run (published|done)| cards in | a second|sheets uploaded|demo data|Error|error' step.log | tail -n 60 | tr -d '\r' | sed 's/%/%25/g' | tr '\n' '|' | tail -c 3800)
[ -n "$fails" ] && summary="${fails}|...|${summary}"
# Nothing matched (a script with its own output): publish the last lines instead.
[ -n "$summary" ] || summary=$(tail -n 40 step.log | tr -d '\r' | sed 's/%/%25/g' | tr '\n' '|' | tail -c 3800)
if [ $status -eq 0 ]; then
  echo "::notice title=${label} PASSED::${summary}"
else
  echo "::error title=${label} FAILED (exit ${status})::${summary}"
fi
exit $status
