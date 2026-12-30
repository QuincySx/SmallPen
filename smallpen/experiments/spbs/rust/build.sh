#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=../../../dist/spbs-rust
mkdir -p "$out"
rustc --edition=2024 -O -C panic=abort native.rs -o "$out/native"
rustc --edition=2024 -O --target wasm32-unknown-unknown --crate-type cdylib \
  -C panic=abort -C strip=symbols ${WASM_LD:+-C linker=$WASM_LD} wasm.rs -o "$out/spbs.wasm"
rustc --edition=2024 -O verify.rs -o "$out/verify"
rustc --edition=2024 -O transaction_test.rs -o "$out/transaction_test"
