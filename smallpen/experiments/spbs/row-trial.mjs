// Benchmark-only layout for rows-v1. Trusted inputs with local child indices.
// Keep the attribute dictionary and tree paths as JSON. No application decoder.
import assert from "node:assert/strict";

const stride = 16;
const absent = 0xffffffff;
const nil = 0xfffffffe;

const uuidBytes = process.env.TEXT_UUID ? 36 : 16;
function writeUUID(bytes, offset, uuid) {
  if (uuidBytes === 36) return bytes.write(uuid, offset);
  const size = bytes.write(uuid.replaceAll("-", ""), offset, 16, "hex");
  assert.equal(size, 16);
  return size;
}

function readUUID(bytes, offset) {
  if (uuidBytes === 36) return bytes.toString("utf8", offset, offset + 36);
  const s = bytes.toString("hex", offset, offset + 16);
  return [
    s.slice(0, 8),
    s.slice(8, 12),
    s.slice(12, 16),
    s.slice(16, 20),
    s.slice(20),
  ].join("-");
}

export function packRows(trees) {
  let count = 0,
    text = 0,
    edges = 0;
  const directory = trees.map(([path, runtime, rows]) => {
    const start = count;
    for (const [id, uuid, , children] of rows) {
      count++;
      text += Buffer.byteLength(id) + uuidBytes;
      edges += children?.length ?? 0;
    }
    return [path, runtime, start, rows.length];
  });
  const size = count * stride + text + edges * 4;
  assert.ok(size < nil);
  const bytes = Buffer.alloc(size);
  let at = 0,
    tail = count * stride;
  for (const [, , rows] of trees) {
    for (const row of rows) {
      const [id, uuid, attribute, children] = row;
      assert.equal(Buffer.byteLength(uuid), 36);
      bytes.writeUInt32LE(attribute, at);
      bytes.writeUInt32LE(tail, at + 4);
      tail += bytes.write(id, tail);
      bytes.writeUInt32LE(tail, at + 8);
      tail += writeUUID(bytes, tail, uuid);
      bytes.writeUInt32LE(
        row.length === 3 ? absent : children === null ? nil : children.length,
        at + 12,
      );
      for (const index of children ?? []) {
        assert.ok(Number.isInteger(index) && index >= 0 && index < rows.length);
        bytes.writeUInt32LE(index, tail);
        tail += 4;
      }
      at += stride;
    }
  }
  assert.equal(tail, size);
  return { directory, bytes };
}

export function unpackRows(directory, bytes) {
  return directory.map(([path, runtime, start, length]) => {
    const rows = Array.from({ length }, (_, i) => {
      const at = (start + i) * stride,
        uuid = bytes.readUInt32LE(at + 8);
      const end = uuid + uuidBytes;
      const row = [
        bytes.toString("utf8", bytes.readUInt32LE(at + 4), uuid),
        readUUID(bytes, uuid),
        bytes.readUInt32LE(at),
      ];
      const count = bytes.readUInt32LE(at + 12);
      if (count !== absent)
        row.push(
          count === nil
            ? null
            : Array.from({ length: count }, (_, j) =>
                bytes.readUInt32LE(end + j * 4),
              ),
        );
      return row;
    });
    return [path, runtime, rows];
  });
}

export function sumWidths(bytes, count, attributes) {
  let sum = 0;
  for (let i = 0; i < count; i++)
    sum += attributes[bytes.readUInt32LE(i * stride)].width;
  return sum;
}
