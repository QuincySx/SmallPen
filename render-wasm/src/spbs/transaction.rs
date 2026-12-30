// Shared SPBS v1 transaction contract: prepare / commit / abort with
// serialized session tracking, bounded scratch journals, and per-board
// last-receipt idempotency cache.
#![allow(dead_code)]

use std::collections::BTreeMap;

use super::kernel;
use super::kernel::*;

const MAX_RECEIPT_CACHE_BOARDS: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DirtySet {
    None,
    Range { first: u32, count: u32 },
    Sparse(Vec<u32>),
    All,
}

impl DirtySet {
    pub fn is_empty(&self) -> bool {
        match self {
            Self::None => true,
            Self::Range { count, .. } => *count == 0,
            Self::Sparse(rows) => rows.is_empty(),
            Self::All => false,
        }
    }

    pub fn row_count(&self) -> usize {
        match self {
            Self::None => 0,
            Self::Range { count, .. } => *count as usize,
            Self::Sparse(rows) => rows.len(),
            Self::All => MAX_ROWS,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct TxReceipt {
    pub session_token: u64,
    pub board_id: u32,
    pub operation_id: u64,
    pub revision: u32,
    pub changed: usize,
    pub dirty: DirtySet,
    pub values: Vec<f64>,
    pub replayed: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum PrepareOutcome {
    Replayed(TxReceipt),
    Prepared {
        revision: u32,
        changed: usize,
        dirty: DirtySet,
        values: Vec<f64>,
    },
}

#[derive(Clone, Debug)]
struct CachedReceipt {
    operation_id: u64,
    base_revision: u32,
    script: Vec<u8>,
    receipt: TxReceipt,
}

#[derive(Debug)]
enum UndoKind {
    None,
    Range { start_offset: usize },
    Sparse,
    MultiOp,
}

#[derive(Debug)]
struct PendingTx {
    board_id: u32,
    operation_id: u64,
    base_revision: u32,
    next_revision: u32,
    changed: usize,
    dirty: DirtySet,
    values: Vec<f64>,
    script: Vec<u8>,
    undo: UndoKind,
}

#[derive(Debug)]
enum MultiUndoEntry {
    Cell(usize, u64),
    U32(u8, usize, u32),
    ByteSlice(usize, Vec<u8>),
    U32Slice(u8, usize, Vec<u32>),
}

pub struct TxManager {
    session_token: u64,
    require_f32_renderable: bool,
    last_receipts: BTreeMap<u32, CachedReceipt>,
    pending: Option<PendingTx>,
    // Bounded reusable rollback journals (zero whole-board copy on sparse edits).
    scratch_range_undo: Vec<u64>,
    scratch_sparse_undo: Vec<(usize, u64)>,
    scratch_multi_undo: Vec<MultiUndoEntry>,
}

impl TxManager {
    pub fn new(require_f32_renderable: bool) -> Self {
        Self {
            session_token: 1,
            require_f32_renderable,
            last_receipts: BTreeMap::new(),
            pending: None,
            scratch_range_undo: Vec::new(),
            scratch_sparse_undo: Vec::new(),
            scratch_multi_undo: Vec::new(),
        }
    }

    pub fn session_token(&self) -> u64 {
        self.session_token
    }

    pub fn has_pending(&self) -> bool {
        self.pending.is_some()
    }

    pub fn pending_dirty(&self) -> Option<&DirtySet> {
        self.pending.as_ref().map(|p| &p.dirty)
    }

    /// Resets session state, invalidating all prior session tokens and clearing
    /// the receipt cache and scratch buffers.
    pub fn reset(&mut self) -> u64 {
        self.pending = None;
        self.last_receipts.clear();
        self.scratch_range_undo.clear();
        self.scratch_range_undo.shrink_to_fit();
        self.scratch_sparse_undo.clear();
        self.scratch_sparse_undo.shrink_to_fit();
        self.scratch_multi_undo.clear();
        self.scratch_multi_undo.shrink_to_fit();
        self.session_token = self.session_token.checked_add(1).unwrap_or(1);
        self.session_token
    }

    pub fn clear_board_cache(&mut self, board_id: u32) {
        self.last_receipts.remove(&board_id);
    }

    /// Validates and stages a transaction in-place against `data` without
    /// publishing the new revision or receipt.
    ///
    /// - If `operation_id` matches the last committed operation on `board_id`
    ///   with identical `expected_revision` and exact `script` bytes, returns
    ///   `PrepareOutcome::Replayed` without modifying `data`.
    /// - If `operation_id` matches the last committed operation with different
    ///   `expected_revision` or different `script` bytes, returns `Err(Error::Conflict)`.
    /// - On any validation error, `data` is completely untouched.
    /// - When `PrepareOutcome::Prepared` is returned, the caller must call either
    ///   `commit(data)` or `abort(data)` before starting another transaction.
    pub fn prepare(
        &mut self,
        session_token: u64,
        board_id: u32,
        expected_revision: u32,
        operation_id: u64,
        data: &mut [u8],
        script: &[u8],
    ) -> Result<PrepareOutcome> {
        self.prepare_with_meta(
            session_token,
            board_id,
            expected_revision,
            operation_id,
            data,
            None,
            None,
            script,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn prepare_with_meta(
        &mut self,
        session_token: u64,
        board_id: u32,
        expected_revision: u32,
        operation_id: u64,
        data: &mut [u8],
        colors: Option<&mut [u32]>,
        flags: Option<&mut [u32]>,
        script: &[u8],
    ) -> Result<PrepareOutcome> {
        if self.pending.is_some() {
            return Err(Error::PendingTx);
        }
        if session_token == 0 || session_token != self.session_token {
            return Err(Error::InvalidSession);
        }
        if operation_id == 0 || board_id == 0 {
            return Err(Error::Invalid);
        }

        let rows = header(data, 1)?;
        if word(data, 8) != board_id {
            return Err(Error::WrongBoard);
        }

        // Check per-board immediate-retry cache BEFORE revision check so an
        // identical retry after a lost response returns the cached receipt and
        // a mismatched retry with the same operation ID reports Conflict.
        if let Some(cached) = self.last_receipts.get(&board_id) {
            if cached.operation_id == operation_id {
                if cached.base_revision == expected_revision && cached.script == script {
                    let mut replayed = cached.receipt.clone();
                    replayed.replayed = true;
                    return Ok(PrepareOutcome::Replayed(replayed));
                }
                return Err(Error::Conflict);
            }
        }

        let kind = match script.get(5).copied() {
            Some(3) => 3,
            Some(4) => 4,
            _ => 2,
        };
        if kind != 4 && script.len() > MAX_SCRIPT {
            return Err(Error::Invalid);
        }
        let count = header(script, kind)?;
        if word(script, 8) != board_id {
            return Err(Error::WrongBoard);
        }
        let rev = word(data, 12);
        if rev != expected_revision || rev != word(script, 12) {
            return Err(Error::Stale);
        }

        self.scratch_range_undo.clear();
        self.scratch_sparse_undo.clear();
        self.scratch_multi_undo.clear();

        let (changed, dirty, values, undo) = match kind {
            3 => self.prepare_range(data, script, rows, count, rev)?,
            4 => self.prepare_multi_op(data, colors, flags, script, rows, count, rev)?,
            _ => self.prepare_steps(data, script, rows, rev)?,
        };

        let next_revision = rev + u32::from(changed > 0);
        let outcome = PrepareOutcome::Prepared {
            revision: next_revision,
            changed,
            dirty: dirty.clone(),
            values: values.clone(),
        };

        self.pending = Some(PendingTx {
            board_id,
            operation_id,
            base_revision: rev,
            next_revision,
            changed,
            dirty,
            values,
            script: script.to_vec(),
            undo,
        });

        Ok(outcome)
    }

    fn prepare_range(
        &mut self,
        data: &mut [u8],
        s: &[u8],
        rows: usize,
        n: usize,
        rev: u32,
    ) -> Result<(usize, DirtySet, Vec<f64>, UndoKind)> {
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

        let start = cell_offset(rows, c as usize, row);
        let mut changed = 0usize;
        let mut first_changed: Option<usize> = None;
        let mut last_changed: usize = 0;

        // Pass 1: validate every target cell (and f32 renderability if enabled)
        // before mutating any byte.
        for i in 0..n {
            let at = start + i * 8;
            let old = check(c, num(data, at))?;
            let next = check(c, edit(op, old, a))?;
            if old != next {
                if self.require_f32_renderable {
                    let r = row + i;
                    let (mut x, mut y, mut w, mut h, mut opacity) = read_row(data, rows, r);
                    match c {
                        0 => x = next,
                        1 => y = next,
                        2 => w = next,
                        3 => h = next,
                        _ => opacity = next,
                    }
                    check_renderable_values(x, y, w, h, opacity)?;
                }
                changed += 1;
                if first_changed.is_none() {
                    first_changed = Some(i);
                }
                last_changed = i;
            }
        }

        if changed == 0 {
            return Ok((0, DirtySet::None, Vec::new(), UndoKind::None));
        }

        if rev == u32::MAX {
            return Err(Error::Exhausted);
        }

        let fc = first_changed.unwrap();
        let span = last_changed - fc + 1;
        let undo_start = start + fc * 8;

        // Reserve rollback slice ONLY for the changed span (no whole-board copy).
        debug_assert!(span <= MAX_ROWS);
        self.scratch_range_undo.clear();
        self.scratch_range_undo.reserve(span);

        for i in fc..=last_changed {
            let at = start + i * 8;
            let old_raw = bits(data, at);
            self.scratch_range_undo.push(old_raw);
            let old = f64::from_bits(old_raw);
            let next = edit(op, old, a);
            if old != next {
                put(data, at, next);
            }
        }

        let dirty = DirtySet::Range {
            first: (row + fc) as u32,
            count: span as u32,
        };
        Ok((
            changed,
            dirty,
            Vec::new(),
            UndoKind::Range {
                start_offset: undo_start,
            },
        ))
    }

    fn prepare_steps(
        &mut self,
        data: &mut [u8],
        s: &[u8],
        rows: usize,
        rev: u32,
    ) -> Result<(usize, DirtySet, Vec<f64>, UndoKind)> {
        let mut pending: BTreeMap<usize, f64> = BTreeMap::new();
        let mut values = Vec::new();
        let mut budget = 1_000_000usize;

        for ins in s[HEADER..].as_chunks::<16>().0.iter() {
            let op = ins[0];
            let c = ins[1];
            let row = word(ins, 4) as usize;
            let a = num(ins, 8);
            if op > 7
                || c >= 5
                || ins[2] != 0
                || ins[3] != 0
                || !a.is_finite()
                || (op == 0 && a != 1.)
                || row >= rows
            {
                return Err(Error::Invalid);
            }
            let start = cell_offset(rows, c as usize, row);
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
                    values.push(old);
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
        if count == 0 {
            return Ok((0, DirtySet::None, values, UndoKind::None));
        }
        if rev == u32::MAX {
            return Err(Error::Exhausted);
        }

        // Collect sorted unique dirty rows (<= MAX_STEPS).
        let mut dirty_rows: Vec<u32> = Vec::with_capacity(count);
        for &at in pending.keys() {
            let cell_index = (at - HEADER) / 8;
            let row = (cell_index % rows) as u32;
            dirty_rows.push(row);
        }
        dirty_rows.sort_unstable();
        dirty_rows.dedup();

        // Validate f32 renderability for every touched row before mutating `data`.
        if self.require_f32_renderable {
            for &r in &dirty_rows {
                let row = r as usize;
                let get_eff = |col: usize| {
                    let off = cell_offset(rows, col, row);
                    pending.get(&off).copied().unwrap_or_else(|| num(data, off))
                };
                check_renderable_values(
                    get_eff(0),
                    get_eff(1),
                    get_eff(2),
                    get_eff(3),
                    get_eff(4),
                )?;
            }
        }

        // Record sparse rollback journal and apply staged writes to `data`.
        self.scratch_sparse_undo.clear();
        self.scratch_sparse_undo.reserve(count);
        for (at, next) in pending {
            self.scratch_sparse_undo.push((at, bits(data, at)));
            put(data, at, next);
        }

        Ok((
            count,
            DirtySet::Sparse(dirty_rows),
            values,
            UndoKind::Sparse,
        ))
    }

    fn rollback_multi_op_scratch(
        &mut self,
        data: &mut [u8],
        colors: &mut Option<&mut [u32]>,
        flags: &mut Option<&mut [u32]>,
    ) {
        for entry in self.scratch_multi_undo.drain(..).rev() {
            match entry {
                MultiUndoEntry::Cell(at, old_raw) => put_bits(data, at, old_raw),
                MultiUndoEntry::U32(col, row, old_val) => {
                    if col == COL_COLOR_ARGB {
                        if let Some(c) = colors.as_deref_mut() {
                            c[row] = old_val;
                        }
                    } else if col == COL_FLAGS {
                        if let Some(f) = flags.as_deref_mut() {
                            f[row] = old_val;
                        }
                    }
                }
                MultiUndoEntry::ByteSlice(start, bytes) => {
                    data[start..start + bytes.len()].copy_from_slice(&bytes);
                }
                MultiUndoEntry::U32Slice(col, first, vals) => {
                    if col == COL_COLOR_ARGB {
                        if let Some(c) = colors.as_deref_mut() {
                            c[first..first + vals.len()].copy_from_slice(&vals);
                        }
                    } else if col == COL_FLAGS {
                        if let Some(f) = flags.as_deref_mut() {
                            f[first..first + vals.len()].copy_from_slice(&vals);
                        }
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn prepare_multi_op(
        &mut self,
        data: &mut [u8],
        mut colors: Option<&mut [u32]>,
        mut flags: Option<&mut [u32]>,
        s: &[u8],
        rows: usize,
        op_count: usize,
        rev: u32,
    ) -> Result<(usize, DirtySet, Vec<f64>, UndoKind)> {
        const DIRTY_SPARSE_LIMIT: usize = 4096;
        let mut off = HEADER;
        let mut budget = 1_000_000usize;
        let mut changed = 0usize;
        let mut dirty_all = false;
        let mut dirty_rows: Vec<u32> = Vec::new();
        let require_f32 = self.require_f32_renderable;

        let res: Result<()> = (|| {
            for _ in 0..op_count {
                if off >= s.len() {
                    return Err(Error::Invalid);
                }
                let sub_kind = s[off];
                match sub_kind {
                    // 1: RangeNumeric (20 bytes)
                    1 => {
                        if s.len().saturating_sub(off) < 20 {
                            return Err(Error::Invalid);
                        }
                        let op = s[off + 1];
                        let c = s[off + 2];
                        let reserved = s[off + 3];
                        let first = word(s, off + 4) as usize;
                        let n = word(s, off + 8) as usize;
                        let a = num(s, off + 12);
                        off += 20;
                        if !(2..=4).contains(&op)
                            || c >= 5
                            || reserved != 0
                            || !a.is_finite()
                            || n == 0
                            || n > rows
                            || first > rows - n
                        {
                            return Err(Error::Invalid);
                        }
                        budget = budget.checked_sub(n).ok_or(Error::Budget)?;
                        let start = cell_offset(rows, c as usize, first);
                        let bulk_undo = n >= 64;
                        if bulk_undo {
                            self.scratch_multi_undo.push(MultiUndoEntry::ByteSlice(
                                start,
                                data[start..start + n * 8].to_vec(),
                            ));
                        }
                        let mut range_changed = 0usize;
                        for i in 0..n {
                            let at = start + i * 8;
                            let old_raw = bits(data, at);
                            let old = check(c, f64::from_bits(old_raw))?;
                            let next = check(c, edit(op, old, a))?;
                            if old != next {
                                let r = first + i;
                                if require_f32 {
                                    let (mut x, mut y, mut w, mut h, mut op_v) =
                                        read_row(data, rows, r);
                                    match c {
                                        0 => x = next,
                                        1 => y = next,
                                        2 => w = next,
                                        3 => h = next,
                                        _ => op_v = next,
                                    }
                                    check_renderable_values(x, y, w, h, op_v)?;
                                }
                                if !bulk_undo {
                                    self.scratch_multi_undo
                                        .push(MultiUndoEntry::Cell(at, old_raw));
                                }
                                put(data, at, next);
                                if !dirty_all {
                                    if dirty_rows.len() < DIRTY_SPARSE_LIMIT {
                                        dirty_rows.push(r as u32);
                                    } else {
                                        dirty_all = true;
                                        dirty_rows.clear();
                                    }
                                }
                                range_changed += 1;
                            }
                        }
                        if bulk_undo && range_changed == 0 {
                            self.scratch_multi_undo.pop();
                        }
                        changed += range_changed;
                    }
                    // 2: RangeU32 (16 bytes)
                    2 => {
                        if s.len().saturating_sub(off) < 16 {
                            return Err(Error::Invalid);
                        }
                        let op = s[off + 1];
                        let c = s[off + 2];
                        let reserved = s[off + 3];
                        let first = word(s, off + 4) as usize;
                        let n = word(s, off + 8) as usize;
                        let operand = word(s, off + 12);
                        off += 16;
                        let valid_op = match c {
                            COL_COLOR_ARGB => op == 2,
                            COL_FLAGS => op == 2 || op == 8 || op == 9,
                            _ => false,
                        };
                        if !valid_op || reserved != 0 || n == 0 || n > rows || first > rows - n {
                            return Err(Error::Invalid);
                        }
                        budget = budget.checked_sub(n).ok_or(Error::Budget)?;
                        let target = if c == COL_COLOR_ARGB {
                            colors.as_deref_mut()
                        } else {
                            flags.as_deref_mut()
                        };
                        let Some(slice) = target else {
                            return Err(Error::Invalid);
                        };
                        if slice.len() < rows {
                            return Err(Error::Invalid);
                        }
                        let bulk_undo = n >= 64;
                        if bulk_undo {
                            self.scratch_multi_undo.push(MultiUndoEntry::U32Slice(
                                c,
                                first,
                                slice[first..first + n].to_vec(),
                            ));
                        }
                        let mut range_changed = 0usize;
                        for i in 0..n {
                            let r = first + i;
                            let old = slice[r];
                            let next = match op {
                                2 => operand,
                                8 => old | operand,
                                _ => old & !operand,
                            };
                            if old != next {
                                if !bulk_undo {
                                    self.scratch_multi_undo.push(MultiUndoEntry::U32(c, r, old));
                                }
                                slice[r] = next;
                                if !dirty_all {
                                    if dirty_rows.len() < DIRTY_SPARSE_LIMIT {
                                        dirty_rows.push(r as u32);
                                    } else {
                                        dirty_all = true;
                                        dirty_rows.clear();
                                    }
                                }
                                range_changed += 1;
                            }
                        }
                        if bulk_undo && range_changed == 0 {
                            self.scratch_multi_undo.pop();
                        }
                        changed += range_changed;
                    }
                    // 3: ScatterSet (12 + count * (4 + val_size) bytes)
                    3 => {
                        if s.len().saturating_sub(off) < 12 {
                            return Err(Error::Invalid);
                        }
                        let c = s[off + 1];
                        let reserved16 = u16::from_le_bytes([s[off + 2], s[off + 3]]);
                        let n = word(s, off + 4) as usize;
                        let reserved32 = word(s, off + 8);
                        off += 12;
                        if c > COL_FLAGS || reserved16 != 0 || reserved32 != 0 || n == 0 || n > rows
                        {
                            return Err(Error::Invalid);
                        }
                        budget = budget.checked_sub(n).ok_or(Error::Budget)?;
                        let entry_size = if c < 5 { 12usize } else { 8usize };
                        let payload_bytes = n.checked_mul(entry_size).ok_or(Error::Invalid)?;
                        if s.len().saturating_sub(off) < payload_bytes {
                            return Err(Error::Invalid);
                        }
                        if c < 5 {
                            for _ in 0..n {
                                let r = word(s, off) as usize;
                                let next = check(c, num(s, off + 4))?;
                                off += 12;
                                if r >= rows {
                                    return Err(Error::Invalid);
                                }
                                let at = cell_offset(rows, c as usize, r);
                                let old_raw = bits(data, at);
                                let old = check(c, f64::from_bits(old_raw))?;
                                if old != next {
                                    if require_f32 {
                                        let (mut x, mut y, mut w, mut h, mut op_v) =
                                            read_row(data, rows, r);
                                        match c {
                                            0 => x = next,
                                            1 => y = next,
                                            2 => w = next,
                                            3 => h = next,
                                            _ => op_v = next,
                                        }
                                        check_renderable_values(x, y, w, h, op_v)?;
                                    }
                                    self.scratch_multi_undo
                                        .push(MultiUndoEntry::Cell(at, old_raw));
                                    put(data, at, next);
                                    if !dirty_all {
                                        if dirty_rows.len() < DIRTY_SPARSE_LIMIT {
                                            dirty_rows.push(r as u32);
                                        } else {
                                            dirty_all = true;
                                            dirty_rows.clear();
                                        }
                                    }
                                    changed += 1;
                                }
                            }
                        } else {
                            let target = if c == COL_COLOR_ARGB {
                                colors.as_deref_mut()
                            } else {
                                flags.as_deref_mut()
                            };
                            let Some(slice) = target else {
                                return Err(Error::Invalid);
                            };
                            if slice.len() < rows {
                                return Err(Error::Invalid);
                            }
                            for _ in 0..n {
                                let r = word(s, off) as usize;
                                let next = word(s, off + 4);
                                off += 8;
                                if r >= rows {
                                    return Err(Error::Invalid);
                                }
                                let old = slice[r];
                                if old != next {
                                    self.scratch_multi_undo.push(MultiUndoEntry::U32(c, r, old));
                                    slice[r] = next;
                                    if !dirty_all {
                                        if dirty_rows.len() < DIRTY_SPARSE_LIMIT {
                                            dirty_rows.push(r as u32);
                                        } else {
                                            dirty_all = true;
                                            dirty_rows.clear();
                                        }
                                    }
                                    changed += 1;
                                }
                            }
                        }
                    }
                    // 4: WhereSet (28 bytes)
                    4 => {
                        if s.len().saturating_sub(off) < 28 {
                            return Err(Error::Invalid);
                        }
                        let cmp = s[off + 1];
                        let src_c = s[off + 2];
                        let dst_c = s[off + 3];
                        let first = word(s, off + 4) as usize;
                        let n = word(s, off + 8) as usize;
                        let threshold = num(s, off + 12);
                        let dst_bits = bits(s, off + 20);
                        off += 28;
                        if cmp > 5
                            || src_c >= 5
                            || dst_c > COL_FLAGS
                            || !threshold.is_finite()
                            || n == 0
                            || n > rows
                            || first > rows - n
                        {
                            return Err(Error::Invalid);
                        }
                        budget = budget.checked_sub(n).ok_or(Error::Budget)?;
                        let dst_f64 = if dst_c < 5 {
                            Some(check(dst_c, f64::from_bits(dst_bits))?)
                        } else {
                            None
                        };
                        let dst_u32 = dst_bits as u32;
                        if dst_c >= 5 {
                            let ok = if dst_c == COL_COLOR_ARGB {
                                colors.as_deref().is_some_and(|sl| sl.len() >= rows)
                            } else {
                                flags.as_deref().is_some_and(|sl| sl.len() >= rows)
                            };
                            if !ok {
                                return Err(Error::Invalid);
                            }
                        }
                        let bulk_undo = n >= 64;
                        if bulk_undo {
                            if dst_c < 5 {
                                let dst_start = cell_offset(rows, dst_c as usize, first);
                                self.scratch_multi_undo.push(MultiUndoEntry::ByteSlice(
                                    dst_start,
                                    data[dst_start..dst_start + n * 8].to_vec(),
                                ));
                            } else {
                                let slice = if dst_c == COL_COLOR_ARGB {
                                    colors.as_deref().unwrap()
                                } else {
                                    flags.as_deref().unwrap()
                                };
                                self.scratch_multi_undo.push(MultiUndoEntry::U32Slice(
                                    dst_c,
                                    first,
                                    slice[first..first + n].to_vec(),
                                ));
                            }
                        }
                        let mut where_changed = 0usize;
                        for i in 0..n {
                            let r = first + i;
                            let src_at = cell_offset(rows, src_c as usize, r);
                            let v = check(src_c, num(data, src_at))?;
                            let matched = match cmp {
                                0 => v < threshold,
                                1 => v <= threshold,
                                2 => v > threshold,
                                3 => v >= threshold,
                                4 => v == threshold,
                                _ => v != threshold,
                            };
                            if !matched {
                                continue;
                            }
                            if let Some(next) = dst_f64 {
                                let dst_at = cell_offset(rows, dst_c as usize, r);
                                let old_raw = bits(data, dst_at);
                                let old = check(dst_c, f64::from_bits(old_raw))?;
                                if old != next {
                                    if require_f32 {
                                        let (mut x, mut y, mut w, mut h, mut op_v) =
                                            read_row(data, rows, r);
                                        match dst_c {
                                            0 => x = next,
                                            1 => y = next,
                                            2 => w = next,
                                            3 => h = next,
                                            _ => op_v = next,
                                        }
                                        check_renderable_values(x, y, w, h, op_v)?;
                                    }
                                    if !bulk_undo {
                                        self.scratch_multi_undo
                                            .push(MultiUndoEntry::Cell(dst_at, old_raw));
                                    }
                                    put(data, dst_at, next);
                                    if !dirty_all {
                                        if dirty_rows.len() < DIRTY_SPARSE_LIMIT {
                                            dirty_rows.push(r as u32);
                                        } else {
                                            dirty_all = true;
                                            dirty_rows.clear();
                                        }
                                    }
                                    where_changed += 1;
                                }
                            } else {
                                let slice = if dst_c == COL_COLOR_ARGB {
                                    colors.as_deref_mut().unwrap()
                                } else {
                                    flags.as_deref_mut().unwrap()
                                };
                                let old = slice[r];
                                if old != dst_u32 {
                                    if !bulk_undo {
                                        self.scratch_multi_undo
                                            .push(MultiUndoEntry::U32(dst_c, r, old));
                                    }
                                    slice[r] = dst_u32;
                                    if !dirty_all {
                                        if dirty_rows.len() < DIRTY_SPARSE_LIMIT {
                                            dirty_rows.push(r as u32);
                                        } else {
                                            dirty_all = true;
                                            dirty_rows.clear();
                                        }
                                    }
                                    where_changed += 1;
                                }
                            }
                        }
                        if bulk_undo && where_changed == 0 {
                            self.scratch_multi_undo.pop();
                        }
                        changed += where_changed;
                    }
                    _ => return Err(Error::Invalid),
                }
            }
            if off != s.len() {
                return Err(Error::Invalid);
            }
            if changed > 0 && rev == u32::MAX {
                return Err(Error::Exhausted);
            }
            Ok(())
        })();

        if let Err(err) = res {
            self.rollback_multi_op_scratch(data, &mut colors, &mut flags);
            return Err(err);
        }

        if changed == 0 {
            return Ok((0, DirtySet::None, Vec::new(), UndoKind::None));
        }
        let dirty = if dirty_all {
            DirtySet::All
        } else {
            dirty_rows.sort_unstable();
            dirty_rows.dedup();
            DirtySet::Sparse(dirty_rows)
        };
        Ok((changed, dirty, Vec::new(), UndoKind::MultiOp))
    }

    /// Publishes the prepared transaction: updates the board header revision,
    /// clears the rollback journal, and caches the receipt for immediate-retry
    /// deduplication.
    pub fn commit(&mut self, data: &mut [u8]) -> Result<TxReceipt> {
        let Some(tx) = self.pending.take() else {
            return Err(Error::NoPendingTx);
        };
        if header(data, 1).is_err() || word(data, 8) != tx.board_id {
            return Err(Error::WrongBoard);
        }
        if tx.changed > 0 {
            data[12..16].copy_from_slice(&tx.next_revision.to_le_bytes());
        }
        self.scratch_range_undo.clear();
        self.scratch_sparse_undo.clear();
        self.scratch_multi_undo.clear();

        let receipt = TxReceipt {
            session_token: self.session_token,
            board_id: tx.board_id,
            operation_id: tx.operation_id,
            revision: tx.next_revision,
            changed: tx.changed,
            dirty: tx.dirty,
            values: tx.values,
            replayed: false,
        };

        if self.last_receipts.len() >= MAX_RECEIPT_CACHE_BOARDS
            && !self.last_receipts.contains_key(&tx.board_id)
        {
            if let Some(&first_key) = self.last_receipts.keys().next() {
                self.last_receipts.remove(&first_key);
            }
        }
        self.last_receipts.insert(
            tx.board_id,
            CachedReceipt {
                operation_id: tx.operation_id,
                base_revision: tx.base_revision,
                script: tx.script,
                receipt: receipt.clone(),
            },
        );
        Ok(receipt)
    }

    /// Rolls back the prepared transaction bit-for-bit (preserving signed zero)
    /// and leaves revision and receipt cache unchanged.
    pub fn abort(&mut self, data: &mut [u8]) -> Result<()> {
        self.abort_with_meta(data, None, None)
    }

    pub fn abort_with_meta(
        &mut self,
        data: &mut [u8],
        mut colors: Option<&mut [u32]>,
        mut flags: Option<&mut [u32]>,
    ) -> Result<()> {
        let Some(tx) = self.pending.take() else {
            return Err(Error::NoPendingTx);
        };
        if header(data, 1).is_err() || word(data, 8) != tx.board_id {
            return Err(Error::WrongBoard);
        }
        match tx.undo {
            UndoKind::None => {}
            UndoKind::Range { start_offset } => {
                for (i, &old_raw) in self.scratch_range_undo.iter().enumerate() {
                    put_bits(data, start_offset + i * 8, old_raw);
                }
            }
            UndoKind::Sparse => {
                for &(at, old_raw) in self.scratch_sparse_undo.iter().rev() {
                    put_bits(data, at, old_raw);
                }
            }
            UndoKind::MultiOp => {
                self.rollback_multi_op_scratch(data, &mut colors, &mut flags);
            }
        }
        data[12..16].copy_from_slice(&tx.base_revision.to_le_bytes());
        self.scratch_range_undo.clear();
        self.scratch_sparse_undo.clear();
        self.scratch_multi_undo.clear();
        Ok(())
    }

    /// One-call convenience adapter: prepare + commit in one step.
    pub fn execute_atomic(
        &mut self,
        session_token: u64,
        board_id: u32,
        expected_revision: u32,
        operation_id: u64,
        data: &mut [u8],
        script: &[u8],
    ) -> Result<TxReceipt> {
        match self.prepare(
            session_token,
            board_id,
            expected_revision,
            operation_id,
            data,
            script,
        )? {
            PrepareOutcome::Replayed(receipt) => Ok(receipt),
            PrepareOutcome::Prepared { .. } => self.commit(data),
        }
    }

    /// Exposes the current undo buffer capacities for memory-bound verification.
    pub fn scratch_capacities(&self) -> (usize, usize) {
        (
            self.scratch_range_undo.capacity(),
            self.scratch_sparse_undo.capacity(),
        )
    }

    /// Keeps compatibility helper delegating to kernel::run.
    pub fn run_legacy(data: &mut [u8], script: &[u8], out: &mut kernel::Receipt) -> Result<()> {
        kernel::run(data, script, out)
    }
}
