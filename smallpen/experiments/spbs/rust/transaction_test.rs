// Comprehensive tests for the shared SPBS transaction contract.
#[path = "../../../../render-wasm/src/spbs/kernel.rs"]
mod kernel;
#[path = "../../../../render-wasm/src/spbs/transaction.rs"]
mod transaction;

use kernel::{
    COL_COLOR_ARGB, COL_FLAGS, Error, HEADER, ROW_FLAG_VISIBLE, Receipt, bits, cell_offset, num,
    put, read_row, run, validate_board,
};
use transaction::{DirtySet, PrepareOutcome, TxManager};

fn make_board(board: u32, rev: u32, rows: &[(f64, f64, f64, f64, f64)]) -> Vec<u8> {
    let n = rows.len();
    let mut buf = vec![0u8; HEADER + 40 * n];
    buf[..5].copy_from_slice(b"SPBS\x01");
    buf[5] = 1;
    buf[8..12].copy_from_slice(&board.to_le_bytes());
    buf[12..16].copy_from_slice(&rev.to_le_bytes());
    buf[16..20].copy_from_slice(&(n as u32).to_le_bytes());
    for (r, &(x, y, w, h, op)) in rows.iter().enumerate() {
        put(&mut buf, cell_offset(n, 0, r), x);
        put(&mut buf, cell_offset(n, 1, r), y);
        put(&mut buf, cell_offset(n, 2, r), w);
        put(&mut buf, cell_offset(n, 3, r), h);
        put(&mut buf, cell_offset(n, 4, r), op);
    }
    buf
}

fn make_range(board: u32, rev: u32, op: u8, col: u8, first: u32, count: u32, arg: f64) -> Vec<u8> {
    let mut buf = vec![0u8; 40];
    buf[..5].copy_from_slice(b"SPBS\x01");
    buf[5] = 3;
    buf[8..12].copy_from_slice(&board.to_le_bytes());
    buf[12..16].copy_from_slice(&rev.to_le_bytes());
    buf[16..20].copy_from_slice(&count.to_le_bytes());
    buf[20] = op;
    buf[21] = col;
    buf[24..28].copy_from_slice(&first.to_le_bytes());
    buf[28..36].copy_from_slice(&arg.to_le_bytes());
    buf
}

fn make_script(board: u32, rev: u32, steps: &[(u8, u8, u32, f64)]) -> Vec<u8> {
    let mut buf = vec![0u8; HEADER + 16 * steps.len()];
    buf[..5].copy_from_slice(b"SPBS\x01");
    buf[5] = 2;
    buf[8..12].copy_from_slice(&board.to_le_bytes());
    buf[12..16].copy_from_slice(&rev.to_le_bytes());
    buf[16..20].copy_from_slice(&(steps.len() as u32).to_le_bytes());
    for (i, &(op, col, row, arg)) in steps.iter().enumerate() {
        let p = HEADER + 16 * i;
        buf[p] = op;
        buf[p + 1] = col;
        buf[p + 4..p + 8].copy_from_slice(&row.to_le_bytes());
        buf[p + 8..p + 16].copy_from_slice(&arg.to_le_bytes());
    }
    buf
}

fn test_idempotent_retry_and_conflict() {
    let mut board = make_board(1, 0, &[(10.0, 20.0, 30.0, 40.0, 1.0)]);
    let mut mgr = TxManager::new(true);
    let tok = mgr.session_token();
    let script = make_range(1, 0, 3, 0, 0, 1, 5.0); // x[0] += 5

    let r1 = mgr
        .execute_atomic(tok, 1, 0, 101, &mut board, &script)
        .unwrap();
    assert_eq!(r1.revision, 1);
    assert_eq!(r1.changed, 1);
    assert!(!r1.replayed);
    assert_eq!(r1.dirty, DirtySet::Range { first: 0, count: 1 });
    assert_eq!(num(&board, cell_offset(1, 0, 0)), 15.0);

    // Retry after lost response: identical op_id, expected_rev, and exact script bytes.
    let r_retry = mgr
        .execute_atomic(tok, 1, 0, 101, &mut board, &script)
        .unwrap();
    assert!(r_retry.replayed);
    assert_eq!(r_retry.revision, 1);
    assert_eq!(r_retry.changed, 1);
    assert_eq!(num(&board, cell_offset(1, 0, 0)), 15.0); // NOT 20.0!

    // Same op_id with different bytes -> Conflict.
    let diff_script = make_range(1, 0, 3, 0, 0, 1, 6.0);
    assert_eq!(
        mgr.execute_atomic(tok, 1, 0, 101, &mut board, &diff_script),
        Err(Error::Conflict)
    );
    assert_eq!(num(&board, cell_offset(1, 0, 0)), 15.0);

    // Same op_id with different expected_revision -> Conflict.
    let next_rev_script = make_range(1, 1, 3, 0, 0, 1, 5.0);
    assert_eq!(
        mgr.execute_atomic(tok, 1, 1, 101, &mut board, &next_rev_script),
        Err(Error::Conflict)
    );

    // Different op_id with stale revision -> Stale.
    assert_eq!(
        mgr.execute_atomic(tok, 1, 0, 102, &mut board, &script),
        Err(Error::Stale)
    );

    // Advance with op_id 102, then retry older op_id 101 -> Stale (only last receipt cached).
    let r2 = mgr
        .execute_atomic(tok, 1, 1, 102, &mut board, &next_rev_script)
        .unwrap();
    assert_eq!(r2.revision, 2);
    assert_eq!(num(&board, cell_offset(1, 0, 0)), 20.0);
    assert_eq!(
        mgr.execute_atomic(tok, 1, 0, 101, &mut board, &script),
        Err(Error::Stale)
    );
}

fn test_prepare_commit_abort_and_signed_zero() {
    let mut board = make_board(
        2,
        5,
        &[
            (-0.0, 1.0, 10.0, 20.0, 1.0),
            (5.0, 6.0, 10.0, 20.0, 0.5),
            (9.0, 8.0, 10.0, 20.0, 0.25),
        ],
    );
    let snapshot = board.clone();
    assert_eq!(bits(&board, cell_offset(3, 0, 0)), (-0.0f64).to_bits());

    let mut mgr = TxManager::new(true);
    let tok = mgr.session_token();

    // No-op signed zero: setting -0.0 to +0.0 is unchanged (IEEE -0.0 == +0.0).
    let noop = make_script(2, 5, &[(2, 0, 0, 0.0), (0, 0, 0, 1.0)]);
    let r_noop = mgr.execute_atomic(tok, 2, 5, 1, &mut board, &noop).unwrap();
    assert_eq!(r_noop.changed, 0);
    assert_eq!(r_noop.revision, 5);
    assert_eq!(r_noop.dirty, DirtySet::None);
    assert_eq!(board, snapshot);

    // Stage sparse mutation on row 0 (-0.0 -> 42.0) and row 2 (opacity 0.25 -> 0.75), then abort!
    let sparse = make_script(
        2,
        5,
        &[
            (2, 0, 0, 42.0),
            (0, 0, 0, 1.0),
            (2, 4, 2, 0.75),
            (1, 0, 0, 3.0), // sum x[0..3] observes staged 42 + 5 + 9 = 56
        ],
    );
    let prep = mgr.prepare(tok, 2, 5, 2, &mut board, &sparse).unwrap();
    match prep {
        PrepareOutcome::Prepared {
            revision,
            changed,
            dirty,
            values,
        } => {
            assert_eq!(revision, 6);
            assert_eq!(changed, 2);
            assert_eq!(dirty, DirtySet::Sparse(vec![0, 2]));
            assert_eq!(values, vec![42.0, 56.0]);
        }
        _ => panic!("expected Prepared"),
    }
    // Staged values visible in buffer; header revision still 5 until commit.
    assert_eq!(num(&board, cell_offset(3, 0, 0)), 42.0);
    assert_eq!(kernel::word(&board, 12), 5);
    assert!(mgr.has_pending());
    // Concurrent prepare rejected while pending.
    assert_eq!(
        mgr.prepare(tok, 2, 5, 3, &mut board, &sparse),
        Err(Error::PendingTx)
    );

    // Abort must restore exact bits including -0.0!
    mgr.abort(&mut board).unwrap();
    assert!(!mgr.has_pending());
    assert_eq!(board, snapshot);
    assert_eq!(bits(&board, cell_offset(3, 0, 0)), (-0.0f64).to_bits());

    // Range prepare + abort must also restore exact -0.0 bit pattern!
    let range = make_range(2, 5, 3, 0, 0, 3, 1.0);
    let prep_r = mgr.prepare(tok, 2, 5, 2, &mut board, &range).unwrap();
    assert!(matches!(
        prep_r,
        PrepareOutcome::Prepared {
            changed: 3,
            dirty: DirtySet::Range { first: 0, count: 3 },
            ..
        }
    ));
    assert_eq!(num(&board, cell_offset(3, 0, 0)), 1.0);
    mgr.abort(&mut board).unwrap();
    assert_eq!(board, snapshot);
    assert_eq!(bits(&board, cell_offset(3, 0, 0)), (-0.0f64).to_bits());

    // Now prepare + commit succeeds and bumps revision.
    let _ = mgr.prepare(tok, 2, 5, 2, &mut board, &range).unwrap();
    let rec = mgr.commit(&mut board).unwrap();
    assert_eq!(rec.revision, 6);
    assert_eq!(kernel::word(&board, 12), 6);
    assert_eq!(num(&board, cell_offset(3, 0, 0)), 1.0);
}

fn test_invalid_last_row_overflow_exhausted_and_reset() {
    let mut board = make_board(
        3,
        0,
        &[(1.0, 2.0, 10.0, 10.0, 1.0), (1.0, 2.0, 0.5, 10.0, 1.0)],
    );
    let before = board.clone();
    let mut mgr = TxManager::new(true);
    let tok = mgr.session_token();

    // Invalid last row in range edit: width[1] = 0.5 - 1.0 = -0.5 -> Error::Value, untouched.
    let bad_last = make_range(3, 0, 3, 2, 0, 2, -1.0);
    assert_eq!(
        mgr.execute_atomic(tok, 3, 0, 1, &mut board, &bad_last),
        Err(Error::Value)
    );
    assert_eq!(board, before);

    // f32 overflow rejected when require_f32_renderable = true.
    let huge = make_range(3, 0, 2, 0, 0, 1, 1e300);
    assert_eq!(
        mgr.execute_atomic(tok, 3, 0, 2, &mut board, &huge),
        Err(Error::Value)
    );
    assert_eq!(board, before);

    // f32 endpoint x + width overflow rejected.
    let near_max = make_script(3, 0, &[(2, 0, 0, 3.0e38), (2, 2, 0, 3.0e38)]);
    assert_eq!(
        mgr.execute_atomic(tok, 3, 0, 3, &mut board, &near_max),
        Err(Error::Value)
    );
    assert_eq!(board, before);

    // Revision exhausted.
    let mut max_board = make_board(3, u32::MAX, &[(1.0, 2.0, 10.0, 10.0, 1.0)]);
    let max_before = max_board.clone();
    let inc = make_range(3, u32::MAX, 3, 0, 0, 1, 1.0);
    assert_eq!(
        mgr.execute_atomic(tok, 3, u32::MAX, 4, &mut max_board, &inc),
        Err(Error::Exhausted)
    );
    assert_eq!(max_board, max_before);

    // Reset invalidates previous session token and clears receipt cache.
    let ok_edit = make_range(3, 0, 3, 0, 0, 1, 2.0);
    mgr.execute_atomic(tok, 3, 0, 5, &mut board, &ok_edit)
        .unwrap();
    let tok2 = mgr.reset();
    assert_ne!(tok2, tok);
    assert_eq!(
        mgr.execute_atomic(tok, 3, 1, 6, &mut board, &make_range(3, 1, 3, 0, 0, 1, 2.0)),
        Err(Error::InvalidSession)
    );
    // After reset, old op_id 5 is no longer cached as a replay; stale rev 0 fails with Stale.
    assert_eq!(
        mgr.execute_atomic(tok2, 3, 0, 5, &mut board, &ok_edit),
        Err(Error::Stale)
    );
}

fn test_single_edit_no_whole_board_copy() {
    let rows: Vec<_> = (0..100_000)
        .map(|i| {
            (
                (i % 400) as f64 * 20.0,
                (i / 400) as f64 * 20.0,
                16.0,
                16.0,
                1.0,
            )
        })
        .collect();
    let mut board = make_board(9, 0, &rows);
    assert_eq!(validate_board(&board, true).unwrap(), (9, 0, 100_000));

    let mut mgr = TxManager::new(true);
    let tok = mgr.session_token();

    // Single-row range edit on a 100k board: range undo capacity must stay tiny (<= 16, NOT 100_000).
    let one_range = make_range(9, 0, 3, 0, 42_000, 1, 7.5);
    let prep = mgr.prepare(tok, 9, 0, 1, &mut board, &one_range).unwrap();
    assert!(matches!(
        prep,
        PrepareOutcome::Prepared {
            changed: 1,
            dirty: DirtySet::Range {
                first: 42_000,
                count: 1
            },
            ..
        }
    ));
    let (range_cap, sparse_cap) = mgr.scratch_capacities();
    assert!(
        range_cap <= 16,
        "unexpected range undo capacity: {range_cap}"
    );
    assert_eq!(sparse_cap, 0);
    let r = mgr.commit(&mut board).unwrap();
    assert_eq!(r.revision, 1);

    // Single-row script edit on 100k board: sparse undo capacity stays tiny.
    let one_script = make_script(9, 1, &[(3, 1, 99_999, -3.25)]);
    let prep2 = mgr.prepare(tok, 9, 1, 2, &mut board, &one_script).unwrap();
    assert!(matches!(
        prep2,
        PrepareOutcome::Prepared {
            changed: 1,
            dirty: DirtySet::Sparse(ref rows),
            ..
        } if rows == &[99_999]
    ));
    let (_, sparse_cap2) = mgr.scratch_capacities();
    assert!(
        sparse_cap2 <= 16,
        "unexpected sparse undo capacity: {sparse_cap2}"
    );
    mgr.commit(&mut board).unwrap();

    // Legacy one-call adapter still matches kernel::run.
    let mut legacy_board = board.clone();
    let mut rec = Receipt::default();
    let s = make_range(9, 2, 3, 0, 0, 5, 1.0);
    run(&mut legacy_board, &s, &mut rec).unwrap();
    let tx_rec = mgr.execute_atomic(tok, 9, 2, 3, &mut board, &s).unwrap();
    assert_eq!(tx_rec.revision, rec.revision);
    assert_eq!(tx_rec.changed, rec.changed);
    assert_eq!(board, legacy_board);
}

fn make_multi_op(board: u32, rev: u32, ops: &[Vec<u8>]) -> Vec<u8> {
    let total: usize = 20 + ops.iter().map(|o| o.len()).sum::<usize>();
    let mut b = Vec::with_capacity(total);
    b.extend_from_slice(b"SPBS\x01\x04\x00\x00");
    b.extend_from_slice(&board.to_le_bytes());
    b.extend_from_slice(&rev.to_le_bytes());
    b.extend_from_slice(&(ops.len() as u32).to_le_bytes());
    for op in ops {
        b.extend_from_slice(op);
    }
    b
}

fn sub_range_num(op: u8, col: u8, first: u32, count: u32, operand: f64) -> Vec<u8> {
    let mut b = vec![0u8; 20];
    b[0] = 1;
    b[1] = op;
    b[2] = col;
    b[4..8].copy_from_slice(&first.to_le_bytes());
    b[8..12].copy_from_slice(&count.to_le_bytes());
    b[12..20].copy_from_slice(&operand.to_le_bytes());
    b
}

fn sub_range_u32(op: u8, col: u8, first: u32, count: u32, operand: u32) -> Vec<u8> {
    let mut b = vec![0u8; 16];
    b[0] = 2;
    b[1] = op;
    b[2] = col;
    b[4..8].copy_from_slice(&first.to_le_bytes());
    b[8..12].copy_from_slice(&count.to_le_bytes());
    b[12..16].copy_from_slice(&operand.to_le_bytes());
    b
}

fn sub_scatter_u32(col: u8, entries: &[(u32, u32)]) -> Vec<u8> {
    let mut b = vec![0u8; 12 + entries.len() * 8];
    b[0] = 3;
    b[1] = col;
    b[4..8].copy_from_slice(&(entries.len() as u32).to_le_bytes());
    for (i, &(row, val)) in entries.iter().enumerate() {
        let off = 12 + i * 8;
        b[off..off + 4].copy_from_slice(&row.to_le_bytes());
        b[off + 4..off + 8].copy_from_slice(&val.to_le_bytes());
    }
    b
}

fn sub_where(
    cmp: u8,
    src_col: u8,
    dst_col: u8,
    first: u32,
    count: u32,
    threshold: f64,
    dst_bits: u64,
) -> Vec<u8> {
    let mut b = vec![0u8; 28];
    b[0] = 4;
    b[1] = cmp;
    b[2] = src_col;
    b[3] = dst_col;
    b[4..8].copy_from_slice(&first.to_le_bytes());
    b[8..12].copy_from_slice(&count.to_le_bytes());
    b[12..20].copy_from_slice(&threshold.to_le_bytes());
    b[20..28].copy_from_slice(&dst_bits.to_le_bytes());
    b
}

fn test_multi_op_color_flags_scatter_where_and_rollback() {
    let rows: Vec<_> = (0..400)
        .map(|i| (i as f64 * 10.0, 20.0, 10.0 + (i % 50) as f64, 30.0, 1.0))
        .collect();
    let mut board = make_board(11, 0, &rows);
    let mut colors = vec![0xff112233u32; 400];
    let mut flags = vec![ROW_FLAG_VISIBLE; 400];
    let mut mgr = TxManager::new(true);
    let tok = mgr.session_token();

    // Atomic batch: shift x & y, recolor 300 sparse rows (>256!), hide rows 0..10,
    // and where(width > 40) set color = 0xffef4444.
    let scatter_entries: Vec<(u32, u32)> = (0..300).map(|i| (i, 0xff224466 + i)).collect();
    let batch = make_multi_op(
        11,
        0,
        &[
            sub_range_num(3, 0, 0, 400, 5.0),
            sub_range_num(3, 1, 0, 400, -3.0),
            sub_scatter_u32(COL_COLOR_ARGB, &scatter_entries),
            sub_range_u32(9, COL_FLAGS, 0, 10, ROW_FLAG_VISIBLE),
            sub_where(2, 2, COL_COLOR_ARGB, 0, 400, 40.0, 0xffef4444u64),
        ],
    );

    let prep = mgr
        .prepare_with_meta(
            tok,
            11,
            0,
            77,
            &mut board,
            Some(&mut colors),
            Some(&mut flags),
            &batch,
        )
        .unwrap();
    assert!(matches!(prep, PrepareOutcome::Prepared { revision: 1, .. }));
    let rec = mgr.commit(&mut board).unwrap();
    assert_eq!(rec.revision, 1);
    assert_eq!(read_row(&board, 400, 0).0, 5.0);
    assert_eq!(read_row(&board, 400, 0).1, 17.0);
    assert_eq!(flags[0], 0);
    assert_eq!(flags[9], 0);
    assert_eq!(flags[10], ROW_FLAG_VISIBLE);
    // Row 35 has width 10 + 35 = 45 > 40 -> overridden to 0xffef4444
    assert_eq!(colors[35], 0xffef4444);
    // Row 12 has width 10 + 12 = 22 <= 40 -> keeps scatter color
    assert_eq!(colors[12], 0xff224466 + 12);

    // Mid-batch failure: first 3 ops mutate numeric/color/flags, 4th op makes width negative -> FULL rollback!
    let board_snap = board.clone();
    let colors_snap = colors.clone();
    let flags_snap = flags.clone();
    let failing = make_multi_op(
        11,
        1,
        &[
            sub_range_num(3, 0, 0, 50, 100.0),
            sub_range_u32(2, COL_COLOR_ARGB, 0, 50, 0xffabcdef),
            sub_range_u32(8, COL_FLAGS, 0, 10, ROW_FLAG_VISIBLE),
            sub_range_num(3, 2, 0, 50, -999.0),
        ],
    );
    assert_eq!(
        mgr.prepare_with_meta(
            tok,
            11,
            1,
            78,
            &mut board,
            Some(&mut colors),
            Some(&mut flags),
            &failing,
        ),
        Err(Error::Value)
    );
    assert_eq!(board, board_snap);
    assert_eq!(colors, colors_snap);
    assert_eq!(flags, flags_snap);

    // Prepare + explicit abort_with_meta restores numeric + color + flags bit-for-bit.
    let abortable = make_multi_op(
        11,
        1,
        &[
            sub_range_num(3, 0, 0, 5, 12.0),
            sub_range_u32(2, COL_COLOR_ARGB, 0, 5, 0xff00ff00),
            sub_range_u32(8, COL_FLAGS, 0, 5, ROW_FLAG_VISIBLE),
        ],
    );
    mgr.prepare_with_meta(
        tok,
        11,
        1,
        79,
        &mut board,
        Some(&mut colors),
        Some(&mut flags),
        &abortable,
    )
    .unwrap();
    mgr.abort_with_meta(&mut board, Some(&mut colors), Some(&mut flags))
        .unwrap();
    assert_eq!(board, board_snap);
    assert_eq!(colors, colors_snap);
    assert_eq!(flags, flags_snap);
}

fn main() {
    test_idempotent_retry_and_conflict();
    test_prepare_commit_abort_and_signed_zero();
    test_invalid_last_row_overflow_exhausted_and_reset();
    test_single_edit_no_whole_board_copy();
    test_multi_op_color_flags_scatter_where_and_rollback();
    println!("Transaction contract tests: all passed");
}
