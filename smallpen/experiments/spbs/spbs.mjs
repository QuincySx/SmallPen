// SmallPen Binary Script v1. Little-endian numeric projections of one board.
// Input must be an exclusively owned Uint8Array for the duration of execute.
const HEADER = 20;
const STEP = 16;
const BOARD = 1;
const SCRIPT = 2;
const RANGE_EDIT = 3;
function frameSize(kind, count) {
  if (kind === RANGE_EDIT) return 40;
  return HEADER + count * (kind === BOARD ? columns.length * 8 : STEP);
}
const columns = ["x", "y", "width", "height", "opacity"];
const operations = [
  "read",
  "sum",
  "set",
  "add",
  "multiply",
  "min",
  "max",
  "countZero",
];
const isRange = (code) => code === 1 || code >= 5;
const maxRows = 100_000;
const maxSteps = 256;

function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

function uint(n) {
  return Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
}

function valid(column, value) {
  if (
    !Number.isFinite(value) ||
    (column >= 2 && value < 0) ||
    (column === 4 && value > 1)
  )
    throw new Error("Invalid " + columns[column]);
  return value;
}

function frame(kind, board, revision, count) {
  requireValue(
    uint(board) && board > 0 && uint(revision),
    "Invalid board or revision",
  );
  requireValue(
    uint(count) && count > 0 && count <= (kind === SCRIPT ? maxSteps : maxRows),
    "Invalid count",
  );
  const v = new DataView(new ArrayBuffer(frameSize(kind, count)));
  v.setUint32(0, 0x53425053, true); // SPBS
  v.setUint8(4, 1);
  v.setUint8(5, kind);
  v.setUint32(8, board, true);
  v.setUint32(12, revision, true);
  v.setUint32(16, count, true);
  return v;
}

function open(bytes, kind) {
  requireValue(
    bytes instanceof Uint8Array &&
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteLength >= HEADER,
    "Invalid buffer",
  );
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  requireValue(
    v.getUint32(0, true) === 0x53425053 &&
      v.getUint8(4) === 1 &&
      v.getUint8(5) === kind &&
      v.getUint16(6, true) === 0,
    "Invalid header",
  );
  const count = v.getUint32(16, true);
  requireValue(
    v.getUint32(8, true) &&
      count &&
      count <= (kind === SCRIPT ? maxSteps : maxRows) &&
      v.byteLength === frameSize(kind, count),
    "Invalid size or board",
  );
  return v;
}

// A parser can stream one resolved row at a time without building a node array.
export class BoardWriter {
  #view;
  #rows;
  #index = 0;
  constructor(board, revision, rows) {
    this.#view = frame(BOARD, board, revision, rows);
    this.#rows = rows;
  }
  append(x, y, width, height, opacity = 1) {
    requireValue(this.#index < this.#rows, "Board is full");
    const pos = HEADER + this.#index * 8,
      stride = this.#rows * 8;
    this.#view.setFloat64(pos, valid(0, x), true);
    this.#view.setFloat64(pos + stride, valid(1, y), true);
    this.#view.setFloat64(pos + 2 * stride, valid(2, width), true);
    this.#view.setFloat64(pos + 3 * stride, valid(3, height), true);
    this.#view.setFloat64(pos + 4 * stride, valid(4, opacity), true);
    this.#index++;
    return this;
  }
  finish() {
    requireValue(this.#index === this.#rows, "Incomplete board");
    return new Uint8Array(this.#view.buffer);
  }
}

export function encodeBoard(board, revision, nodes) {
  const writer = new BoardWriter(board, revision, nodes.length);
  for (const n of nodes) writer.append(n.x, n.y, n.width, n.height, n.opacity);
  return writer.finish();
}

export class Script {
  #view;
  #pos = HEADER;
  constructor(board, revision, steps) {
    this.#view = frame(SCRIPT, board, revision, steps);
  }

  emit(op, field, row, value, count = 1) {
    const v = this.#view,
      pos = this.#pos;
    const code = operations.indexOf(op),
      c = columns.indexOf(field);
    const query = code === 0 || isRange(code);
    requireValue(
      pos < v.byteLength &&
        code >= 0 &&
        c >= 0 &&
        uint(row) &&
        uint(count) &&
        count > 0 &&
        (isRange(code) || count === 1) &&
        (query ? value === undefined : Number.isFinite(value)),
      "Invalid instruction",
    );
    v.setUint8(pos, code);
    v.setUint8(pos + 1, c);
    v.setUint32(pos + 4, row, true);
    v.setFloat64(pos + 8, query ? count : value, true);
    this.#pos += STEP;
    return this;
  }

  read(field, row) {
    return this.emit("read", field, row);
  }
  set(field, row, value) {
    return this.emit("set", field, row, value);
  }
  add(field, row, value) {
    return this.emit("add", field, row, value);
  }
  multiply(field, row, value) {
    return this.emit("multiply", field, row, value);
  }
  reduce(op, field, row, count) {
    return this.emit(op, field, row, undefined, count);
  }
  finish() {
    requireValue(this.#pos === this.#view.byteLength, "Incomplete script");
    return new Uint8Array(this.#view.buffer);
  }
}

export function encodeScript(board, revision, steps) {
  const script = new Script(board, revision, steps.length);
  for (const { op, field, row, value, count } of steps)
    script.emit(op, field, row, value, count);
  return script.finish();
}

export function readCell(bytes, field, row) {
  const data = open(bytes, BOARD),
    rows = data.getUint32(16, true);
  const c = columns.indexOf(field);
  requireValue(c >= 0 && uint(row) && row < rows, "Invalid cell");
  return valid(c, data.getFloat64(HEADER + (c * rows + row) * 8, true));
}

export function rangeEdit(board, revision, op, field, row, count, value) {
  const code = operations.indexOf(op),
    c = columns.indexOf(field);
  requireValue(
    code >= 2 && code <= 4 && c >= 0 && uint(row) && Number.isFinite(value),
    "Invalid edit",
  );
  const v = frame(RANGE_EDIT, board, revision, count);
  v.setUint8(20, code);
  v.setUint8(21, c);
  v.setUint32(24, row, true);
  v.setFloat64(28, value, true);
  return new Uint8Array(v.buffer);
}

// A single contiguous edit visits each cell once per pass. Exclusive ownership
// keeps the validated inputs stable until the write pass finishes.
function applyRange(data, script, revision, rows) {
  const count = script.getUint32(16, true);
  const code = script.getUint8(20),
    c = script.getUint8(21);
  const row = script.getUint32(24, true),
    arg = script.getFloat64(28, true);
  requireValue(
    code >= 2 &&
      code <= 4 &&
      c < columns.length &&
      !script.getUint16(22, true) &&
      !script.getUint32(36, true) &&
      row + count <= rows &&
      Number.isFinite(arg),
    "Invalid edit",
  );
  const start = HEADER + (c * rows + row) * 8,
    end = start + count * 8;
  let changedCells = 0;
  for (let at = start; at < end; at += 8) {
    const old = valid(c, data.getFloat64(at, true));
    const next = valid(
      c,
      code === 2 ? arg : code === 3 ? old + arg : old * arg,
    );
    if (next !== old) changedCells++;
  }
  if (changedCells) {
    requireValue(revision < 0xffffffff, "Revision exhausted");
    for (let at = start; at < end; at += 8) {
      const old = data.getFloat64(at, true);
      const next = code === 2 ? arg : code === 3 ? old + arg : old * arg;
      if (next !== old) data.setFloat64(at, next, true);
    }
    data.setUint32(12, ++revision, true);
  }
  return { revision, changedCells, results: [] };
}

// Row numbers belong to a specific board revision. Validate each accessed
// cell. Stage writes until all instructions succeed, including the last one.
export function execute(bytes, program) {
  const data = open(bytes, BOARD),
    script = open(program, program?.[5] === RANGE_EDIT ? RANGE_EDIT : SCRIPT);
  const revision = data.getUint32(12, true),
    rows = data.getUint32(16, true);
  requireValue(
    data.getUint32(8, true) === script.getUint32(8, true),
    "Wrong board",
  );
  requireValue(revision === script.getUint32(12, true), "Stale revision");
  if (script.getUint8(5) === RANGE_EDIT)
    return applyRange(data, script, revision, rows);
  const writes = new Map(),
    results = [];
  let budget = 1_000_000;
  for (let pos = HEADER; pos < script.byteLength; pos += STEP) {
    const code = script.getUint8(pos),
      c = script.getUint8(pos + 1);
    const row = script.getUint32(pos + 4, true),
      arg = script.getFloat64(pos + 8, true);
    const count = isRange(code) ? arg : 1;
    requireValue(
      code < operations.length &&
        c < columns.length &&
        script.getUint16(pos + 2, true) === 0 &&
        Number.isFinite(arg) &&
        (code !== 0 || arg === 1) &&
        uint(count) &&
        count > 0 &&
        row + count <= rows,
      "Invalid instruction",
    );
    budget -= count;
    requireValue(budget >= 0, "Work limit exceeded");
    const offset = HEADER + (c * rows + row) * 8;
    const read = (at) => writes.get(at) ?? valid(c, data.getFloat64(at, true));
    if (isRange(code)) {
      let result = code === 5 ? Infinity : code === 6 ? -Infinity : 0;
      const pending = writes.size > 0;
      for (let at = offset; at < offset + count * 8; at += 8) {
        const value = pending ? read(at) : valid(c, data.getFloat64(at, true));
        if (code === 1) result += value;
        else if (code === 5) result = Math.min(result, value);
        else if (code === 6) result = Math.max(result, value);
        else if (value === 0) result++;
      }
      requireValue(Number.isFinite(result), "Sum overflow");
      results.push(result);
    } else {
      const old = read(offset);
      if (code === 0) results.push(old);
      else {
        const next = valid(
          c,
          code === 2 ? arg : code === 3 ? old + arg : old * arg,
        );
        if (next === data.getFloat64(offset, true)) writes.delete(offset);
        else writes.set(offset, next);
      }
    }
  }
  const nextRevision = revision + Number(writes.size > 0);
  requireValue(uint(nextRevision), "Revision exhausted");
  if (writes.size) {
    for (const [at, value] of writes) data.setFloat64(at, value, true);
    data.setUint32(12, nextRevision, true);
  }
  return { revision: nextRevision, changedCells: writes.size, results };
}
