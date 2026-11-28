#!/bin/bash
# usage: drive.sh label1:mode label2:mode ...
S=/tmp/claude-0/-home-user-little-gatsby/c78be249-e467-5ef1-85c2-484134603e4b/scratchpad/wds/measure
cd /home/user/little-gatsby/examples/benchmark-api
export LITTLE_GATSBY_VERBOSE=1
for spec in "$@"; do
  label=${spec%%:*}; mode=${spec##*:}
  D=$S/runs/$label; mkdir -p $D; rm -f bench-logs/*
  echo "=== $label ($mode) start $(date +%T) load $(cut -d' ' -f1-3 /proc/loadavg)"
  if [ "$mode" = on ]; then export LITTLE_GATSBY_WASM_DATA=1; else unset LITTLE_GATSBY_WASM_DATA; fi
  BENCH_TRACE_DIR=$D node $S/bench-traced.mjs --sites api --json $D/bench.json > $D/bench.out 2>&1
  echo "=== $label exit $? $(date +%T)"
  cp bench-logs/* $D/
done
