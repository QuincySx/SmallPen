# SmallPen Binary Script (SPBS) v1

Experimental numeric board projection and bounded operations. No dependencies.
Run from the SmallPen workspace with Node 24.

```sh
node experiments/spbs/demo.mjs
node --test test/spbs.test.mjs
```

The demo transfers a script through a MessageChannel, computes against the
existing buffer, changes two cells, writes a new binary snapshot to a private
directory and verifies the result after reopening. It never writes design files.

## Frames

One message contains exactly one frame. All multibyte values are little-endian.
Both forms have the same 20-byte header.

| Offset | Bytes | Meaning |
| --- | --- | --- |
| 0 | 4 | ASCII SPBS |
| 4 | 1 | Version 1 |
| 5 | 1 | 1 board, 2 script |
| 6 | 2 | Reserved, zero |
| 8 | 4 | Nonzero unsigned board handle |
| 12 | 4 | Unsigned board revision or required base revision |
| 16 | 4 | Unsigned row or instruction count |

A board holds 1 to 100,000 rows. Five dense columns follow in order, x, y,
width, height, opacity. Each cell is a finite binary64. Width and height must
be nonnegative. Opacity defaults to one and must be in [0, 1].
Offset = 20 + 8 * (column * rowCount + row). Row numbers are zero-based.

Scripts contain 1 to 256 instructions of 16 bytes each. Each instruction holds
an opcode (u8), column (u8), two zero bytes, row (u32), and operand (binary64).

| Opcode | Action | Operand |
| --- | --- | --- |
| 0 | read | 1 |
| 1 | sum | positive integer row count starting at row |
| 2 | set | new value |
| 3 | add | increment |
| 4 | multiply | factor |
| 5 | min | positive integer row count |
| 6 | max | positive integer row count |
| 7 | countZero | positive integer row count |

Read, sum, min, max and countZero append to results. Sum processes rows in increasing order
with binary64 arithmetic. The total work limit is one million cell visits.
No arbitrary code, jumps, file access or host callbacks are available.

## Ownership and failure

The host must own a private, stable board buffer and serialize writers.
Assign handles within a session and never reuse a handle with an old revision
for different content. Reordering nodes requires a fresh revision. This
projection has no persistent node identity, Token bindings, or layout rules.
Keep the row-to-node mapping outside the frame. Use HTML and CSS as the source.

Execution checks headers and accessed values, without scanning untouched cells.
Pending changes are visible to subsequent instructions. An error throws before
publication. A net change increments the revision once. A stale retry throws
even if the original call succeeded. Read the current state before deciding
whether to issue another edit. Never automatically rebase add or multiply.

The receipt is local. Snapshot publication uses a complete file in the demo.
Concurrent readers, crash recovery, durable replay receipts, permissions and
HTML writeback need a separate host integration before production use.

## Comparing representations

Run from the SmallPen workspace. Each output line is one JSON sample.

```sh
node --expose-gc experiments/spbs/benchmark.mjs examples/common-components.smallpen
```

Append local package paths for more editor fixtures. Use ROWS_ONLY=1 to skip
synthetic and message tests. TEXT_UUID=1 selects the text UUID control.

- Flat data compares five numeric fields with equal values. The irregular
  input uses deterministic fractions. Time is in microseconds per operation,
  sizes in bytes. Time uses a median of nine batches after adaptive warmup.
  Retained memory uses the median of five post-GC deltas of heapUsed plus
  arrayBuffers. JIT compilation and object shapes can affect the results.
- Native loops exclude decoding, version guards and transaction setup. The
  transaction comparison includes script encoding, JSON parsing or binary
  instruction access, revision checks, staged edits and a local receipt.
  It uses a JSON reference for the same commands, not the editor save API.
- The compact test uses the project's editorRows encoder. The five-column
  experiment keeps the rest of the attribute dictionary and tree rows in JSON.
  The row trial separately packs IDs, runtime UUIDs, attribute references and
  child offsets, retaining JSON attributes and directory. It requires local
  child offsets and canonical UUIDs. Its private format is for trusted test
  inputs only. Both paths check exact reconstruction against the JSON data.
  Compression uses Brotli quality 4 separately per payload. Read timings
  include a width sum, and binary receive includes one copy. No transport,
  rendering, HTML persistence or server-side projection is included.

## Direct binary API

BoardWriter accepts one row at a time. Script writes a known number of operations
directly into one frame. Both finish methods expose the completed buffer without
copying. The original object-based encoders remain available for callers.
Use readCell for local scalar reads. A local receipt is never serialized here.

```js
const data = new BoardWriter(1, 7, 2).append(0, 0, 16, 16).append(20, 0, 16, 16).finish();
const edit = rangeEdit(1, 7, "add", "x", 0, 2, 10);
const receipt = execute(data, edit);
const x = readCell(data, "x", 1);
```

Frame kind 3 is a single 40-byte range edit. The header count is the number of
rows (1 to 100,000). At byte 20 it has a set, add or multiply instruction with
the first row and the scalar operand. Bytes 36 through 39 must be zero.
Older readers reject this kind. Use only with peers that support it.
The first pass validates all cells and counts changes. The second pass writes
the changes and advances the revision once. No per-row transaction map is needed.
Exclusive buffer ownership is required throughout. A range cannot be combined
with other commands in one script. Multiple ordinary scripts commit separately.

Run `node experiments/spbs/ranges.mjs` for the contiguous update benchmark.
