#!/usr/bin/env bash
# Runs the whole study: isolation checks, then 2 and 4 agents on setups A, B and C, twice,
# interleaved so drift on the machine hits every setup alike, then a soak per setup.
# Results land in results/; summarize.mjs turns them into results/summary.md.
# Uses only temp folders and the headless Chrome it starts; never ~/.chauffeur.
set -euo pipefail
cd "$(dirname "$0")"
ROUNDS="${ROUNDS:-2}"
SOAK="${SOAK:-100}"
(cd ../../.. && cargo build --release -p browser-study)
bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null
mkdir -p results
node isolation.mjs results/isolation.json >/dev/null
for round in $(seq 1 "$ROUNDS"); do
  for agents in 2 4; do
    for setup in A B C; do
      echo "round $round, $agents agents, setup $setup"
      node run.mjs "$setup" "$agents" "results/run-$setup-$agents-$round.json" >/dev/null
    done
  done
done
# The same 4 agents once more, memory read as physical footprint (see lib.mjs).
for setup in A B C; do
  echo "footprint, 4 agents, setup $setup"
  STUDY_METRIC=footprint node run.mjs "$setup" 4 "results/footprint-$setup-4.json" >/dev/null
done
for setup in A B C; do
  echo "chatty $setup"
  node chatty.mjs "$setup" 6 "results/chatty-$setup.json" >/dev/null
  STUDY_METRIC=footprint node chatty.mjs "$setup" 6 "results/chatty-footprint-$setup.json" >/dev/null
done
for setup in A B C; do
  echo "soak $setup ($SOAK turns)"
  node soak.mjs "$setup" "$SOAK" "results/soak-$setup.json" >/dev/null
done
node summarize.mjs > results/summary.md
cat results/summary.md
