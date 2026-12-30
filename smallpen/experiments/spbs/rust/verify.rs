// Input is generated locally by verify.mjs using the reference JS interpreter.
#[path = "../../../../render-wasm/src/spbs/kernel.rs"]
mod kernel;
#[path = "../../../../render-wasm/src/spbs/transaction.rs"]
mod transaction;
use kernel::{MAX_BOARD, MAX_SCRIPT, Receipt, pack, run};
use std::io::{Read, stdin};
use transaction::TxManager;
fn read_u32(reader: &mut impl Read) -> usize {
    let mut b = [0; 4];
    reader.read_exact(&mut b).unwrap();
    u32::from_le_bytes(b) as usize
}
fn bytes(reader: &mut impl Read, limit: usize) -> Vec<u8> {
    let n = read_u32(reader);
    assert!(n <= limit);
    let mut buf = vec![0; n];
    reader.read_exact(&mut buf).unwrap();
    buf
}
fn main() {
    let mut input = stdin().lock();
    let n = read_u32(&mut input);
    for i in 0..n {
        let mut board = bytes(&mut input, MAX_BOARD);
        let mut tx_board = board.clone();
        let script = bytes(&mut input, MAX_SCRIPT);
        let expected = bytes(&mut input, MAX_BOARD);
        let result = read_u32(&mut input);
        let values = bytes(&mut input, 256 * 8);
        let mut out = Receipt::default();
        let mut mgr = TxManager::new(false);
        let tok = mgr.session_token();
        let board_id = if tx_board.len() >= 12 {
            u32::from_le_bytes(tx_board[8..12].try_into().unwrap())
        } else {
            0
        };
        let rev = if tx_board.len() >= 16 {
            u32::from_le_bytes(tx_board[12..16].try_into().unwrap())
        } else {
            0
        };
        let tx_res = mgr.execute_atomic(tok, board_id, rev, 1, &mut tx_board, &script);
        match run(&mut board, &script, &mut out) {
            Ok(()) => {
                let tx_rec =
                    tx_res.unwrap_or_else(|e| panic!("tx failed on valid case {i}: {e:?}"));
                assert_eq!(tx_rec.changed, out.changed, "tx changed case {i}");
                assert_eq!(tx_rec.revision, out.revision, "tx rev case {i}");
                assert_eq!(tx_rec.values, out.values, "tx values case {i}");
                assert_eq!(tx_board, expected, "tx board case {i}");
                assert_eq!(out.changed, result, "case {i}");
                assert_eq!(
                    out.revision,
                    u32::from_le_bytes(expected[12..16].try_into().unwrap())
                );
                assert_eq!(
                    values,
                    out.values
                        .iter()
                        .flat_map(|x| x.to_le_bytes())
                        .collect::<Vec<_>>()
                );
                let mut upload = Vec::new();
                // SPBS accepts finite binary64; the renderer requires finite binary32.
                let fits = board[20..]
                    .as_chunks::<8>()
                    .0
                    .iter()
                    .all(|bytes| (f64::from_le_bytes(*bytes) as f32).is_finite());
                assert_eq!(pack(&board, &mut upload).is_ok(), fits);
                assert_eq!(upload.len(), 4 + (board.len() - 20) / 40 * 112);
            }
            Err(_) => {
                assert!(tx_res.is_err(), "tx succeeded on invalid case {i}");
                assert_eq!(tx_board, expected, "tx mutated on invalid case {i}");
                assert_eq!(result, u32::MAX as usize, "case {i}");
                assert!(out.values.is_empty());
            }
        }
        assert_eq!(board, expected, "case {i}");
    }
    println!("Native parity: {n} cases");
}
