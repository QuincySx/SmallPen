//! Feature-gated (`spbs`) resident SPBS v1 session integrated directly into
//! `render-wasm`. Shares the exact same `kernel.rs` and `transaction.rs`
//! source used by the standalone SPBS prototype.

#[cfg(feature = "spbs-direct")]
pub(crate) mod draw;
pub(crate) mod kernel;
pub(crate) mod transaction;

use std::collections::HashSet;

use macros::wasm_error;
use skia_safe as skia;

use crate::error::{Error, Result};
use crate::mem;
use crate::shapes::{BlendMode, Fill, Frame, Rect, SolidColor, Type};
use crate::state::State;
use crate::utils::uuid_from_u32_quartet;
use crate::uuid::Uuid;
use crate::with_state;

use kernel::{
    read_row, size_preserving_range, validate_board, Error as SpbsError, ROW_FLAG_VISIBLE,
};
use transaction::{DirtySet, PrepareOutcome, TxManager, TxReceipt};

pub(crate) const SPBS_ABI_VERSION: u32 = 1;
pub(crate) const CAP_INTEGRATED_TX: u32 = 1 << 0;
#[cfg(feature = "spbs-direct")]
pub(crate) const CAP_DIRECT_DRAW: u32 = 1 << 1;
pub(crate) const CAP_MULTI_OP: u32 = 1 << 2;
#[cfg(feature = "spbs-direct")]
pub(crate) const CAP_DIRTY_REPAINT: u32 = 1 << 3;

pub(crate) const LOAD_FLAG_CLIP_CONTENT: u32 = 1 << 0;
pub(crate) const LOAD_FLAG_ROOT_HAS_FILL: u32 = 1 << 1;
pub(crate) const LOAD_FLAG_DIRECT_ONLY: u32 = 1 << 2;

const RECEIPT_FLAG_REPLAYED: u32 = 1 << 0;
const RECEIPT_FLAG_VALID: u32 = 1 << 1;

#[derive(Clone, Debug)]
pub(crate) struct RootMeta {
    pub id: Uuid,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub clip_content: bool,
    pub fill_argb: Option<u32>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct LastReceiptState {
    pub valid: bool,
    pub replayed: bool,
    pub error_code: i32,
    pub session_token: u64,
    pub board_id: u32,
    pub revision: u32,
    pub changed: u32,
    pub dirty_rows: u32,
    pub values: Vec<f64>,
}

pub(crate) struct SpbsSession {
    pub row_count: usize,
    pub direct_only: bool,
    pub root: RootMeta,
    pub root_rect: skia::Rect,
    pub board_bytes: Vec<u8>,
    pub row_uuids: Vec<Uuid>,
    pub row_argbs: Vec<u32>,
    pub row_flags: Vec<u32>,
    /// Precomputed aligned `f32` render bounds + opacity (updated on commit).
    pub rx1: Vec<f32>,
    pub ry1: Vec<f32>,
    pub rx2: Vec<f32>,
    pub ry2: Vec<f32>,
    pub row_opacity: Vec<f32>,
    pub tx: TxManager,
    pub last_receipt: LastReceiptState,
    #[cfg(feature = "spbs-direct")]
    pub resident_surface: Option<draw::ResidentSurface>,
    #[cfg(feature = "spbs-direct")]
    pub last_drawn_rows: u32,
    /// Test-only fault injection:
    /// -1 = disabled, >=0 = fail sync after N shape writes, -2 = also fail recovery.
    pub debug_fail_after: i32,
    pub debug_fail_recovery: bool,
}

impl SpbsSession {
    fn from_receipt(r: &TxReceipt) -> LastReceiptState {
        LastReceiptState {
            valid: true,
            replayed: r.replayed,
            error_code: 0,
            session_token: r.session_token,
            board_id: r.board_id,
            revision: r.revision,
            changed: r.changed as u32,
            dirty_rows: r.dirty.row_count() as u32,
            values: r.values.clone(),
        }
    }

    fn from_error(session_token: u64, board_id: u32, err: SpbsError) -> LastReceiptState {
        LastReceiptState {
            valid: false,
            replayed: false,
            error_code: err as i32,
            session_token,
            board_id,
            revision: 0,
            changed: 0,
            dirty_rows: 0,
            values: Vec::new(),
        }
    }

    fn update_render_cache_for_dirty(&mut self, dirty: &DirtySet) {
        let n = self.row_count;
        match dirty {
            DirtySet::None => {}
            DirtySet::All => {
                for row in 0..n {
                    let (x, y, w, h, op) = read_row(&self.board_bytes, n, row);
                    let (x1, x2) = size_preserving_range(x, x + w);
                    let (y1, y2) = size_preserving_range(y, y + h);
                    self.rx1[row] = x1;
                    self.ry1[row] = y1;
                    self.rx2[row] = x2;
                    self.ry2[row] = y2;
                    self.row_opacity[row] = op as f32;
                }
                #[cfg(feature = "spbs-direct")]
                if let Some(rs) = self.resident_surface.as_mut() {
                    rs.mark_full_dirty();
                }
            }
            DirtySet::Range { first, count } => {
                let start = *first as usize;
                let end = start + *count as usize;
                let mut union: Option<skia::Rect> = None;
                for row in start..end {
                    let old_r = skia::Rect::from_ltrb(
                        self.rx1[row],
                        self.ry1[row],
                        self.rx2[row],
                        self.ry2[row],
                    );
                    let (x, y, w, h, op) = read_row(&self.board_bytes, n, row);
                    let (x1, x2) = size_preserving_range(x, x + w);
                    let (y1, y2) = size_preserving_range(y, y + h);
                    self.rx1[row] = x1;
                    self.ry1[row] = y1;
                    self.rx2[row] = x2;
                    self.ry2[row] = y2;
                    self.row_opacity[row] = op as f32;
                    let new_r = skia::Rect::from_ltrb(x1, y1, x2, y2);
                    let both = skia::Rect::join2(old_r, new_r);
                    union = Some(match union {
                        Some(prev) => skia::Rect::join2(prev, both),
                        None => both,
                    });
                }
                #[cfg(feature = "spbs-direct")]
                if let (Some(rs), Some(u)) = (self.resident_surface.as_mut(), union) {
                    rs.mark_dirty_rect(u);
                }
            }
            DirtySet::Sparse(rows) => {
                let mut union: Option<skia::Rect> = None;
                for &r in rows {
                    let row = r as usize;
                    let old_r = skia::Rect::from_ltrb(
                        self.rx1[row],
                        self.ry1[row],
                        self.rx2[row],
                        self.ry2[row],
                    );
                    let (x, y, w, h, op) = read_row(&self.board_bytes, n, row);
                    let (x1, x2) = size_preserving_range(x, x + w);
                    let (y1, y2) = size_preserving_range(y, y + h);
                    self.rx1[row] = x1;
                    self.ry1[row] = y1;
                    self.rx2[row] = x2;
                    self.ry2[row] = y2;
                    self.row_opacity[row] = op as f32;
                    let new_r = skia::Rect::from_ltrb(x1, y1, x2, y2);
                    let both = skia::Rect::join2(old_r, new_r);
                    union = Some(match union {
                        Some(prev) => skia::Rect::join2(prev, both),
                        None => both,
                    });
                }
                #[cfg(feature = "spbs-direct")]
                if let (Some(rs), Some(u)) = (self.resident_surface.as_mut(), union) {
                    rs.mark_dirty_rect(u);
                }
            }
        }
    }

    pub(crate) fn materialize_into_pool(&self, state: &mut State) -> Result<()> {
        if self.debug_fail_recovery {
            return Err(Error::RecoverableError(
                "spbs: injected recovery failure".to_string(),
            ));
        }

        state.shapes.initialize(self.row_count + 2);
        state.loading = true;

        // 1. Root frame.
        let root_id = self.root.id;
        let root = state.shapes.add_shape(root_id);
        root.set_parent(Uuid::nil());
        root.set_shape_type(Type::Frame(Frame::default()));
        root.set_clip(self.root.clip_content);
        root.set_hidden(false);
        root.set_hide_fill_on_export(false);
        root.set_blend_mode(BlendMode::default());
        root.set_opacity(1.0);
        root.set_rotation(0.0);
        root.set_transform(1.0, 0.0, 0.0, 1.0, 0.0, 0.0);
        let (rx1, rx2) = size_preserving_range(
            self.root.x as f64,
            self.root.x as f64 + self.root.width as f64,
        );
        let (ry1, ry2) = size_preserving_range(
            self.root.y as f64,
            self.root.y as f64 + self.root.height as f64,
        );
        root.set_selrect(rx1, ry1, rx2, ry2);
        root.children = self.row_uuids.clone();
        if let Some(argb) = self.root.fill_argb {
            root.set_fills(vec![Fill::Solid(SolidColor(skia::Color::new(argb)))]);
        } else {
            root.set_fills(Vec::new());
        }

        // 2. Flat leaf rectangles in exact paint order.
        let n = self.row_count;
        for row in 0..n {
            let uuid = self.row_uuids[row];
            let argb = self.row_argbs[row];
            let hidden = (self.row_flags[row] & ROW_FLAG_VISIBLE) == 0;
            let (x, y, w, h, op) = read_row(&self.board_bytes, n, row);
            let (x1, x2) = size_preserving_range(x, x + w);
            let (y1, y2) = size_preserving_range(y, y + h);
            let shape = state.shapes.add_shape(uuid);
            shape.set_parent(root_id);
            shape.set_shape_type(Type::Rect(Rect::default()));
            shape.set_clip(false);
            shape.set_hidden(hidden);
            shape.set_hide_fill_on_export(false);
            shape.set_blend_mode(BlendMode::default());
            shape.set_opacity(op as f32);
            shape.set_rotation(0.0);
            shape.set_transform(1.0, 0.0, 0.0, 1.0, 0.0, 0.0);
            shape.set_selrect(x1, y1, x2, y2);
            shape.set_fills(vec![Fill::Solid(SolidColor(skia::Color::new(argb)))]);
        }

        state.loading = false;
        Ok(())
    }
}

fn sync_row_to_pool(
    state: &mut State,
    board_bytes: &[u8],
    row_count: usize,
    uuid: Uuid,
    argb: u32,
    flags: u32,
    row: usize,
) -> Result<()> {
    let (x, y, w, h, op) = read_row(board_bytes, row_count, row);
    let (x1, x2) = size_preserving_range(x, x + w);
    let (y1, y2) = size_preserving_range(y, y + h);
    let Some(shape) = state.shapes.get_mut(&uuid) else {
        return Err(Error::RecoverableError(
            "spbs: target shape missing from pool".to_string(),
        ));
    };
    shape.set_hidden((flags & ROW_FLAG_VISIBLE) == 0);
    shape.set_opacity(op as f32);
    shape.set_selrect(x1, y1, x2, y2);
    shape.set_fills(vec![Fill::Solid(SolidColor(skia::Color::new(argb)))]);
    state.touch_shape(uuid);
    Ok(())
}

fn sync_dirty_to_pool(
    state: &mut State,
    session: &mut SpbsSession,
    dirty: &DirtySet,
) -> Result<()> {
    if session.direct_only || dirty.is_empty() {
        return Ok(());
    }
    let fail_after = session.debug_fail_after;
    session.debug_fail_after = -1; // one-shot arm
    let mut written: i32 = 0;

    let mut apply_one = |row: usize| -> Result<()> {
        if fail_after >= 0 && written >= fail_after {
            return Err(Error::RecoverableError(
                "spbs: injected sync failure".to_string(),
            ));
        }
        let uuid = session.row_uuids[row];
        let argb = session.row_argbs[row];
        let flags = session.row_flags[row];
        sync_row_to_pool(
            state,
            &session.board_bytes,
            session.row_count,
            uuid,
            argb,
            flags,
            row,
        )?;
        written += 1;
        Ok(())
    };

    match dirty {
        DirtySet::None => Ok(()),
        DirtySet::Range { first, count } => {
            let start = *first as usize;
            let end = start + *count as usize;
            for row in start..end {
                apply_one(row)?;
            }
            Ok(())
        }
        DirtySet::Sparse(rows) => {
            for &r in rows {
                apply_one(r as usize)?;
            }
            Ok(())
        }
        DirtySet::All => {
            for row in 0..session.row_count {
                apply_one(row)?;
            }
            Ok(())
        }
    }
}

fn read_u32(bytes: &[u8], off: &mut usize) -> Result<u32> {
    if bytes.len().saturating_sub(*off) < 4 {
        return Err(Error::RecoverableError(
            "spbs: truncated u32 in payload".to_string(),
        ));
    }
    let v = u32::from_le_bytes(bytes[*off..*off + 4].try_into().unwrap());
    *off += 4;
    Ok(v)
}

fn read_f32(bytes: &[u8], off: &mut usize) -> Result<f32> {
    Ok(f32::from_bits(read_u32(bytes, off)?))
}

fn read_uuid(bytes: &[u8], off: &mut usize) -> Result<Uuid> {
    let a = read_u32(bytes, off)?;
    let b = read_u32(bytes, off)?;
    let c = read_u32(bytes, off)?;
    let d = read_u32(bytes, off)?;
    Ok(uuid_from_u32_quartet(a, b, c, d))
}

#[no_mangle]
pub extern "C" fn spbs_abi_version() -> u32 {
    SPBS_ABI_VERSION
}

#[no_mangle]
pub extern "C" fn spbs_capabilities() -> u32 {
    #[allow(unused_mut)]
    let mut caps = CAP_INTEGRATED_TX | CAP_MULTI_OP;
    #[cfg(feature = "spbs-direct")]
    {
        caps |= CAP_DIRECT_DRAW | CAP_DIRTY_REPAINT;
    }
    caps
}

/// Loads an eligible flat SPBS board + immutable scene metadata into the
/// resident renderer session. Returns `[u64 session_token][u32 board_id]
/// [u32 revision][u32 row_count]` (20 bytes).
#[no_mangle]
#[wasm_error]
pub extern "C" fn spbs_load() -> Result<*mut u8> {
    let payload = mem::bytes();
    let mut off = 0usize;

    let abi = read_u32(&payload, &mut off)?;
    if abi != SPBS_ABI_VERSION {
        return Err(Error::RecoverableError(format!(
            "spbs: unsupported ABI version {abi}"
        )));
    }
    let flags = read_u32(&payload, &mut off)?;
    let root_id = read_uuid(&payload, &mut off)?;
    let root_x = read_f32(&payload, &mut off)?;
    let root_y = read_f32(&payload, &mut off)?;
    let root_w = read_f32(&payload, &mut off)?;
    let root_h = read_f32(&payload, &mut off)?;
    let root_fill_argb = read_u32(&payload, &mut off)?;
    let board_len = read_u32(&payload, &mut off)? as usize;

    if !root_x.is_finite()
        || !root_y.is_finite()
        || !root_w.is_finite()
        || !root_h.is_finite()
        || root_w < 0.0
        || root_h < 0.0
    {
        return Err(Error::RecoverableError(
            "spbs: non-finite root bounds".to_string(),
        ));
    }
    if payload.len().saturating_sub(off) < board_len {
        return Err(Error::RecoverableError(
            "spbs: truncated board bytes".to_string(),
        ));
    }
    let board_bytes = payload[off..off + board_len].to_vec();
    off += board_len;

    let (board_id, revision, row_count) = validate_board(&board_bytes, true)
        .map_err(|e| Error::RecoverableError(format!("spbs: invalid board ({e:?})")))?;

    let expected_tail = row_count
        .checked_mul(20)
        .ok_or_else(|| Error::RecoverableError("spbs: size overflow".to_string()))?;
    if payload.len().saturating_sub(off) != expected_tail {
        return Err(Error::RecoverableError(
            "spbs: row table length mismatch".to_string(),
        ));
    }

    let mut row_uuids = Vec::with_capacity(row_count);
    let mut seen = HashSet::with_capacity(row_count + 1);
    seen.insert(root_id);
    for _ in 0..row_count {
        let id = read_uuid(&payload, &mut off)?;
        if !seen.insert(id) {
            return Err(Error::RecoverableError(
                "spbs: duplicate row UUID".to_string(),
            ));
        }
        row_uuids.push(id);
    }

    let mut row_argbs = Vec::with_capacity(row_count);
    for _ in 0..row_count {
        row_argbs.push(read_u32(&payload, &mut off)?);
    }

    let direct_only = (flags & LOAD_FLAG_DIRECT_ONLY) != 0;
    #[cfg(not(feature = "spbs-direct"))]
    if direct_only {
        return Err(Error::RecoverableError(
            "spbs: direct draw not enabled in this build".to_string(),
        ));
    }

    let (rx1_r, rx2_r) = size_preserving_range(root_x as f64, root_x as f64 + root_w as f64);
    let (ry1_r, ry2_r) = size_preserving_range(root_y as f64, root_y as f64 + root_h as f64);
    let root_rect = skia::Rect::from_ltrb(rx1_r, ry1_r, rx2_r, ry2_r);

    let mut rx1 = Vec::with_capacity(row_count);
    let mut ry1 = Vec::with_capacity(row_count);
    let mut rx2 = Vec::with_capacity(row_count);
    let mut ry2 = Vec::with_capacity(row_count);
    let mut row_opacity = Vec::with_capacity(row_count);
    for row in 0..row_count {
        let (x, y, w, h, op) = read_row(&board_bytes, row_count, row);
        let (x1, x2) = size_preserving_range(x, x + w);
        let (y1, y2) = size_preserving_range(y, y + h);
        rx1.push(x1);
        ry1.push(y1);
        rx2.push(x2);
        ry2.push(y2);
        row_opacity.push(op as f32);
    }

    let root = RootMeta {
        id: root_id,
        x: root_x,
        y: root_y,
        width: root_w,
        height: root_h,
        clip_content: (flags & LOAD_FLAG_CLIP_CONTENT) != 0,
        fill_argb: ((flags & LOAD_FLAG_ROOT_HAS_FILL) != 0).then_some(root_fill_argb),
    };

    let token = with_state!(state, {
        // Advance monotonic session token so reset/reload invalidates prior tokens.
        state.spbs_next_token = state.spbs_next_token.checked_add(1).unwrap_or(1);
        let mut tx = TxManager::new(true);
        while tx.session_token() < state.spbs_next_token {
            tx.reset();
        }
        let token = tx.session_token();
        state.spbs = None;

        let session = SpbsSession {
            row_count,
            direct_only,
            root,
            root_rect,
            board_bytes,
            row_uuids,
            row_argbs,
            row_flags: vec![ROW_FLAG_VISIBLE; row_count],
            rx1,
            ry1,
            rx2,
            ry2,
            row_opacity,
            tx,
            last_receipt: LastReceiptState::default(),
            #[cfg(feature = "spbs-direct")]
            resident_surface: None,
            #[cfg(feature = "spbs-direct")]
            last_drawn_rows: 0,
            debug_fail_after: -1,
            debug_fail_recovery: false,
        };

        if direct_only {
            // Clear ShapesPool so no stale Shapes linger and memory stays minimal.
            state.shapes.initialize(0);
        } else {
            session.materialize_into_pool(state)?;
        }

        state.spbs = Some(session);
        token
    });

    let mut out = Vec::with_capacity(20);
    out.extend_from_slice(&token.to_le_bytes());
    out.extend_from_slice(&board_id.to_le_bytes());
    out.extend_from_slice(&revision.to_le_bytes());
    out.extend_from_slice(&(row_count as u32).to_le_bytes());
    Ok(mem::write_bytes(out))
}

/// Executes an SPBS script transactionally against the resident board and
/// updates dirty `Shape` rows in-place (zero intermediate JS batches).
/// Returns >= 0 (`changed_cells`) on success or `< 0` (`-(Error as i32)`) on
/// SPBS validation/session/conflict error, or `-100` on rolled-back sync error,
/// or `-101` when recovery failed and the session was invalidated.
#[no_mangle]
#[wasm_error]
pub extern "C" fn spbs_execute(
    session_lo: u32,
    session_hi: u32,
    board_id: u32,
    expected_rev: u32,
    op_lo: u32,
    op_hi: u32,
) -> Result<i32> {
    let script = mem::bytes();
    let session_token = ((session_hi as u64) << 32) | (session_lo as u64);
    let op_id = ((op_hi as u64) << 32) | (op_lo as u64);

    with_state!(state, {
        let Some(mut session) = state.spbs.take() else {
            return Ok(-(SpbsError::InvalidSession as i32));
        };

        let prep = session.tx.prepare_with_meta(
            session_token,
            board_id,
            expected_rev,
            op_id,
            &mut session.board_bytes,
            Some(&mut session.row_argbs),
            Some(&mut session.row_flags),
            &script,
        );

        let ret = match prep {
            Err(err) => {
                session.last_receipt = SpbsSession::from_error(session_token, board_id, err);
                state.spbs = Some(session);
                -(err as i32)
            }
            Ok(PrepareOutcome::Replayed(receipt)) => {
                let changed = receipt.changed as i32;
                session.last_receipt = SpbsSession::from_receipt(&receipt);
                state.spbs = Some(session);
                changed
            }
            Ok(PrepareOutcome::Prepared { dirty, .. }) => {
                match sync_dirty_to_pool(state, &mut session, &dirty) {
                    Ok(()) => match session.tx.commit(&mut session.board_bytes) {
                        Ok(receipt) => {
                            let changed = receipt.changed as i32;
                            session.update_render_cache_for_dirty(&receipt.dirty);
                            session.last_receipt = SpbsSession::from_receipt(&receipt);
                            state.spbs = Some(session);
                            changed
                        }
                        Err(err) => {
                            let _ = session.tx.abort_with_meta(
                                &mut session.board_bytes,
                                Some(&mut session.row_argbs),
                                Some(&mut session.row_flags),
                            );
                            session.last_receipt =
                                SpbsSession::from_error(session_token, board_id, err);
                            state.spbs = Some(session);
                            -(err as i32)
                        }
                    },
                    Err(_sync_err) => {
                        // Roll back SPBS columns, colors, and flags bit-for-bit,
                        // discard partially updated pool, and rebuild from committed state.
                        let _ = session.tx.abort_with_meta(
                            &mut session.board_bytes,
                            Some(&mut session.row_argbs),
                            Some(&mut session.row_flags),
                        );
                        match session.materialize_into_pool(state) {
                            Ok(()) => {
                                session.last_receipt = LastReceiptState {
                                    valid: false,
                                    replayed: false,
                                    error_code: 100,
                                    session_token,
                                    board_id,
                                    revision: 0,
                                    changed: 0,
                                    dirty_rows: 0,
                                    values: Vec::new(),
                                };
                                state.spbs = Some(session);
                                -100
                            }
                            Err(_) => {
                                // Recovery failed: invalidate session explicitly.
                                state.shapes.initialize(0);
                                state.spbs = None;
                                -101
                            }
                        }
                    }
                }
            }
        };

        Ok(ret)
    })
}

/// Reads the last SPBS execution receipt.
/// Layout: [u32 flags][i32 error_code][u64 session_token][u32 board_id]
///         [u32 revision][u32 changed][u32 dirty_rows][u32 value_count][f64...]
#[no_mangle]
#[wasm_error]
pub extern "C" fn spbs_read_receipt() -> Result<*mut u8> {
    let rec = with_state!(state, {
        state
            .spbs
            .as_ref()
            .map(|s| s.last_receipt.clone())
            .unwrap_or_default()
    });
    let flags = (if rec.replayed {
        RECEIPT_FLAG_REPLAYED
    } else {
        0
    }) | (if rec.valid { RECEIPT_FLAG_VALID } else { 0 });
    let mut out = Vec::with_capacity(36 + rec.values.len() * 8);
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&rec.error_code.to_le_bytes());
    out.extend_from_slice(&rec.session_token.to_le_bytes());
    out.extend_from_slice(&rec.board_id.to_le_bytes());
    out.extend_from_slice(&rec.revision.to_le_bytes());
    out.extend_from_slice(&rec.changed.to_le_bytes());
    out.extend_from_slice(&rec.dirty_rows.to_le_bytes());
    out.extend_from_slice(&(rec.values.len() as u32).to_le_bytes());
    for v in &rec.values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    Ok(mem::write_bytes(out))
}

/// Exports the committed SPBS v1 board buffer (`[u32 len][board_bytes]`) for
/// materialization on exit, fallback, or HTML persistence.
#[no_mangle]
#[wasm_error]
pub extern "C" fn spbs_read_columns() -> Result<*mut u8> {
    let bytes = with_state!(state, {
        let Some(session) = state.spbs.as_ref() else {
            return Err(Error::RecoverableError(
                "spbs: no active session".to_string(),
            ));
        };
        session.board_bytes.clone()
    });
    let len = bytes.len() as u32;
    let mut out = Vec::with_capacity(4 + bytes.len());
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(&bytes);
    Ok(mem::write_bytes(out))
}

/// Exports the committed per-row metadata (`[u32 row_count][row_argbs u32...][row_flags u32...]`)
/// so materialization preserves dynamic color and visibility edits.
#[no_mangle]
#[wasm_error]
pub extern "C" fn spbs_read_meta() -> Result<*mut u8> {
    let (argbs, flags) = with_state!(state, {
        let Some(session) = state.spbs.as_ref() else {
            return Err(Error::RecoverableError(
                "spbs: no active session".to_string(),
            ));
        };
        (session.row_argbs.clone(), session.row_flags.clone())
    });
    let n = argbs.len() as u32;
    let mut out = Vec::with_capacity(4 + argbs.len() * 8);
    out.extend_from_slice(&n.to_le_bytes());
    for v in &argbs {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for v in &flags {
        out.extend_from_slice(&v.to_le_bytes());
    }
    Ok(mem::write_bytes(out))
}

/// Releases resident SPBS state and advances the session token so prior tokens
/// cannot be reused.
#[no_mangle]
#[wasm_error]
pub extern "C" fn spbs_reset() -> Result<u32> {
    with_state!(state, {
        state.spbs = None;
        state.spbs_next_token = state.spbs_next_token.checked_add(1).unwrap_or(1);
        Ok(state.spbs_next_token as u32)
    })
}

/// Test hook: arm a one-shot failure after `writes` shape updates on the next
/// `spbs_execute`. Pass `-1` to disarm. Set `fail_recovery = 1` to also force
/// recovery rebuild failure (invalidating the session).
#[no_mangle]
#[wasm_error]
pub extern "C" fn spbs_debug_fail_after(writes: i32, fail_recovery: u8) -> Result<()> {
    with_state!(state, {
        if let Some(session) = state.spbs.as_mut() {
            session.debug_fail_after = writes;
            session.debug_fail_recovery = fail_recovery != 0;
        }
    });
    Ok(())
}

/// Reports the number of materialized `Shape` objects currently in `ShapesPool`.
#[no_mangle]
#[wasm_error]
pub extern "C" fn spbs_pool_shape_count() -> Result<u32> {
    with_state!(state, { Ok(state.shapes.len() as u32) })
}
