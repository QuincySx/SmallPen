// SPBS v1: borrowed little-endian frames, with no native alignment requirement.
#![allow(dead_code)]
use std::collections::BTreeMap;

pub const HEADER: usize = 20;
const H: usize = HEADER;
pub const MAX_ROWS: usize = 100_000;
pub const MAX_STEPS: usize = 256;
pub const MAX_MULTI_OPS: usize = 64;
pub const MAX_MULTI_OP_BYTES: usize = 1_048_576;
pub const MAX_BOARD: usize = H + 40 * MAX_ROWS;
pub const MAX_SCRIPT: usize = H + 16 * MAX_STEPS;

pub const COL_COLOR_ARGB: u8 = 5;
pub const COL_FLAGS: u8 = 6;
pub const ROW_FLAG_VISIBLE: u32 = 1 << 0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum Error {
    Invalid = 1,
    WrongBoard = 2,
    Stale = 3,
    Value = 4,
    Exhausted = 5,
    Budget = 6,
    Conflict = 7,
    InvalidSession = 8,
    PendingTx = 9,
    NoPendingTx = 10,
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Default, Debug, Clone, PartialEq)]
pub struct Receipt {
    pub revision: u32,
    pub changed: usize,
    pub values: Vec<f64>,
}

pub fn word(b: &[u8], i: usize) -> u32 {
    u32::from_le_bytes(b[i..i + 4].try_into().unwrap())
}

pub fn num(b: &[u8], i: usize) -> f64 {
    f64::from_le_bytes(b[i..i + 8].try_into().unwrap())
}

pub fn bits(b: &[u8], i: usize) -> u64 {
    u64::from_le_bytes(b[i..i + 8].try_into().unwrap())
}

pub fn put(b: &mut [u8], i: usize, x: f64) {
    b[i..i + 8].copy_from_slice(&x.to_le_bytes())
}

pub fn put_bits(b: &mut [u8], i: usize, raw: u64) {
    b[i..i + 8].copy_from_slice(&raw.to_le_bytes())
}

pub fn header(b: &[u8], kind: u8) -> Result<usize> {
    if b.len() < H
        || &b[..5] != b"SPBS\x01"
        || b[5] != kind
        || b[6] != 0
        || b[7] != 0
        || word(b, 8) == 0
    {
        return Err(Error::Invalid);
    }
    let n = word(b, 16) as usize;
    let length = match kind {
        1 if (1..=MAX_ROWS).contains(&n) => H + 40 * n,
        2 if (1..=MAX_STEPS).contains(&n) => H + 16 * n,
        3 if (1..=MAX_ROWS).contains(&n) => 40,
        4 if (1..=MAX_MULTI_OPS).contains(&n) && b.len() <= MAX_MULTI_OP_BYTES => b.len(),
        _ => return Err(Error::Invalid),
    };
    if length != b.len() {
        return Err(Error::Invalid);
    }
    Ok(n)
}

pub fn check(c: u8, x: f64) -> Result<f64> {
    if x.is_finite() && (c < 2 || x >= 0.) && (c != 4 || x <= 1.) {
        Ok(x)
    } else {
        Err(Error::Value)
    }
}

pub fn edit(op: u8, v: f64, a: f64) -> f64 {
    match op {
        2 => a,
        3 => v + a,
        _ => v * a,
    }
}

#[inline]
pub fn cell_offset(rows: usize, col: usize, row: usize) -> usize {
    H + (col * rows + row) * 8
}

#[inline]
pub fn read_row(data: &[u8], rows: usize, row: usize) -> (f64, f64, f64, f64, f64) {
    let base = H + row * 8;
    let stride = rows * 8;
    (
        num(data, base),
        num(data, base + stride),
        num(data, base + 2 * stride),
        num(data, base + 3 * stride),
        num(data, base + 4 * stride),
    )
}

#[inline]
pub fn size_preserving_range(start: f64, end: f64) -> (f32, f32) {
    let lower = start as f32;
    let mut upper = end as f32;
    let size = (end - start) as f32;
    if lower.is_finite() && upper.is_finite() && size > 0.0 && (upper - lower) < size {
        upper = if upper < 0.0 {
            f32::from_bits(upper.to_bits() - 1)
        } else {
            f32::from_bits(upper.to_bits() + 1)
        };
    }
    (lower, upper)
}

#[inline]
pub fn check_renderable_values(x: f64, y: f64, w: f64, h: f64, op: f64) -> Result<()> {
    let (x1, x2) = size_preserving_range(x, x + w);
    let (y1, y2) = size_preserving_range(y, y + h);
    let a = op as f32;
    if x1.is_finite() && y1.is_finite() && x2.is_finite() && y2.is_finite() && a.is_finite() {
        Ok(())
    } else {
        Err(Error::Value)
    }
}

pub fn validate_board(data: &[u8], require_f32: bool) -> Result<(u32, u32, usize)> {
    let rows = header(data, 1)?;
    let board = word(data, 8);
    let rev = word(data, 12);
    for row in 0..rows {
        let (x, y, w, h, op) = read_row(data, rows, row);
        check(0, x)?;
        check(1, y)?;
        check(2, w)?;
        check(3, h)?;
        check(4, op)?;
        if require_f32 {
            check_renderable_values(x, y, w, h, op)?;
        }
    }
    Ok((board, rev, rows))
}
fn range(data: &mut [u8], s: &[u8], rows: usize, n: usize, rev: u32) -> Result<usize> {
    let op = s[20];
    let c = s[21];
    let row = word(s, 24) as usize;
    let a = num(s, 28);
    if !(2..=4).contains(&op)
        || c >= 5
        || s[22] != 0
        || s[23] != 0
        || word(s, 36) != 0
        || !a.is_finite()
        || n > rows
        || row > rows - n
    {
        return Err(Error::Invalid);
    }
    let start = H + (c as usize * rows + row) * 8;
    let col = &mut data[start..start + 8 * n];
    let mut changed = 0;
    for b in col.as_chunks::<8>().0.iter() {
        let old = check(c, num(b, 0))?;
        changed += usize::from(old != check(c, edit(op, old, a))?);
    }
    if changed > 0 {
        if rev == u32::MAX {
            return Err(Error::Exhausted);
        }
        for b in col.as_chunks_mut::<8>().0.iter_mut() {
            let old = num(b, 0);
            let next = edit(op, old, a);
            if old != next {
                put(b, 0, next)
            }
        }
    }
    Ok(changed)
}

fn steps(data: &mut [u8], s: &[u8], rows: usize, rev: u32, values: &mut Vec<f64>) -> Result<usize> {
    let mut pending = BTreeMap::new();
    let mut budget = 1_000_000usize;
    for ins in s[H..].as_chunks::<16>().0.iter() {
        let op = ins[0];
        let c = ins[1];
        let row = word(ins, 4) as usize;
        let a = num(ins, 8);
        if op > 7 || c >= 5 || ins[2] != 0 || ins[3] != 0 || !a.is_finite() || (op == 0 && a != 1.)
        {
            return Err(Error::Invalid);
        }
        if row >= rows {
            return Err(Error::Invalid);
        }
        let start = H + (c as usize * rows + row) * 8;
        if op == 1 || op >= 5 {
            if a < 1. || a > (rows - row) as f64 || a.trunc() != a {
                return Err(Error::Invalid);
            }
            let n = a as usize;
            budget = budget.checked_sub(n).ok_or(Error::Budget)?;
            let mut result = match op {
                5 => f64::INFINITY,
                6 => f64::NEG_INFINITY,
                _ => 0.,
            };
            for (i, b) in data[start..start + n * 8]
                .as_chunks::<8>()
                .0
                .iter()
                .enumerate()
            {
                let x = if pending.is_empty() {
                    num(b, 0)
                } else {
                    pending
                        .get(&(start + i * 8))
                        .copied()
                        .unwrap_or_else(|| num(b, 0))
                };
                check(c, x)?;
                match op {
                    1 => result += x,
                    5 => result = extreme(result, x, true),
                    6 => result = extreme(result, x, false),
                    _ => result += if x == 0. { 1. } else { 0. },
                }
            }
            if !result.is_finite() {
                return Err(Error::Value);
            }
            values.push(result);
        } else {
            budget = budget.checked_sub(1).ok_or(Error::Budget)?;
            let base = check(c, num(data, start))?;
            let old = pending.get(&start).copied().unwrap_or(base);
            if op == 0 {
                values.push(old)
            } else {
                let next = check(c, edit(op, old, a))?;
                if next == base {
                    pending.remove(&start);
                } else {
                    pending.insert(start, next);
                }
            }
        }
    }
    let count = pending.len();
    if count > 0 && rev == u32::MAX {
        return Err(Error::Exhausted);
    }
    for (at, x) in pending {
        put(data, at, x)
    }
    Ok(count)
}

// JS Math.min/max distinguish negative and positive zero.
pub fn extreme(a: f64, b: f64, min: bool) -> f64 {
    if a == b {
        if min == a.is_sign_negative() {
            return a;
        }
        return b;
    }
    if (a < b) == min {
        return a;
    }
    b
}

pub fn run(data: &mut [u8], s: &[u8], out: &mut Receipt) -> Result<()> {
    out.values.clear();
    out.changed = 0;
    out.revision = 0;
    let rows = header(data, 1)?;
    let kind = if s.get(5) == Some(&3) { 3 } else { 2 };
    let count = header(s, kind)?;
    if word(data, 8) != word(s, 8) {
        return Err(Error::WrongBoard);
    }
    let rev = word(data, 12);
    if rev != word(s, 12) {
        return Err(Error::Stale);
    }
    out.changed = if kind == 3 {
        range(data, s, rows, count, rev)?
    } else {
        steps(data, s, rows, rev, &mut out.values).inspect_err(|_| out.values.clear())?
    };
    out.revision = rev + u32::from(out.changed > 0);
    if out.changed > 0 {
        data[12..16].copy_from_slice(&out.revision.to_le_bytes())
    }
    Ok(())
}

// Headless renderer upload_batch.rs: 104-byte base props + empty section mask.
// Fixture only: root-level rectangles, identity transform, synthetic UUIDs.
pub fn pack(data: &[u8], buf: &mut Vec<u8>) -> Result<()> {
    pack_rows(data, 0, header(data, 1)?, buf)
}
pub fn pack_rows(data: &[u8], first: usize, count: usize, buf: &mut Vec<u8>) -> Result<()> {
    let n = header(data, 1)?;
    if count == 0 || count > n || first > n - count {
        return Err(Error::Invalid);
    }
    let board = word(data, 8);
    buf.resize(4 + 112 * count, 0);
    buf[..4].copy_from_slice(&(count as u32).to_le_bytes());
    for (i, p) in buf[4..].as_chunks_mut::<112>().0.iter_mut().enumerate() {
        let row = first + i;
        let get = |c: u8| check(c, num(data, H + 8 * (row + c as usize * n)));
        let x = get(0)?;
        let y = get(1)?;
        p[..4].copy_from_slice(&108u32.to_le_bytes());
        p[4..8].copy_from_slice(&board.to_le_bytes());
        p[16..20].copy_from_slice(&(row as u32 + 1).to_le_bytes());
        p[36] = 3;
        p[38] = 3;
        for (pos, val) in [
            (44, get(4)?),
            (52, 1.),
            (64, 1.),
            (76, x),
            (80, y),
            (84, x + get(2)?),
            (88, y + get(3)?),
        ] {
            let v = val as f32;
            if !v.is_finite() {
                return Err(Error::Value);
            }
            p[pos..pos + 4].copy_from_slice(&v.to_le_bytes());
        }
    }
    Ok(())
}
