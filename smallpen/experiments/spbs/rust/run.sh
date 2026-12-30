#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=../../../dist/spbs-rust
mkdir -p "$out"
node verify.mjs
for i in 1 2 3; do
  for n in 10000 100000 500000 1000000; do
    node bench.mjs "$n" > "$out/engine-$i-$n.json"
    node --expose-gc objects.mjs "$n" > "$out/objects-$i-$n.json"
  done
  for n in 10000 100000 500000 1000000; do
    node upload.mjs "$n" > "$out/upload-$i-$n.json"
  done
done
node summarize.mjs
