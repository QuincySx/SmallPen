// Host owns a single private instance. Board pointers survive calls until reset.
// Memory growth can invalidate JS views. Refresh those after any exported call.
#[path = "../../../../render-wasm/src/spbs/kernel.rs"]
mod kernel;
use kernel::{MAX_BOARD, MAX_SCRIPT, Receipt};
use std::cell::RefCell;
#[derive(Default)]
struct Engine {
    upload: Vec<u8>,
    boards: Vec<Vec<u8>>,
    script: Vec<u8>,
    out: Receipt,
}
thread_local! {static ENGINE:RefCell<Engine>=RefCell::default();}
#[unsafe(no_mangle)]
pub extern "C" fn init(count: usize, bytes: usize) -> *mut u8 {
    if !(1..=10).contains(&count)
        || !(60..=MAX_BOARD).contains(&bytes)
        || !(bytes - 20).is_multiple_of(40)
    {
        return std::ptr::null_mut();
    }
    ENGINE.with_borrow_mut(|e| {
        e.boards.clear();
        e.boards.resize_with(count, || vec![0; bytes]);
        e.script.resize(MAX_SCRIPT, 0);
        e.out = Receipt::default();
        e.script.as_mut_ptr()
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn board(index: usize) -> *mut u8 {
    ENGINE.with_borrow_mut(|e| {
        e.boards
            .get_mut(index)
            .map_or(std::ptr::null_mut(), Vec::as_mut_ptr)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn execute(index: usize, length: usize) -> i32 {
    ENGINE.with_borrow_mut(|e| {
        e.out.values.clear();
        e.out.changed = 0;
        e.out.revision = 0;
        let (Some(data), Some(script)) = (e.boards.get_mut(index), e.script.get(..length)) else {
            return -1;
        };
        match kernel::run(data, script, &mut e.out) {
            Ok(()) => e.out.changed as i32,
            Err(err) => -(err as i32),
        }
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn result(index: usize) -> f64 {
    ENGINE.with_borrow(|e| e.out.values.get(index).copied().unwrap_or(f64::NAN))
}
#[unsafe(no_mangle)]
pub extern "C" fn result_count() -> usize {
    ENGINE.with_borrow(|e| e.out.values.len())
}
#[unsafe(no_mangle)]
pub extern "C" fn pack(index: usize) -> *const u8 {
    ENGINE.with_borrow_mut(|e| {
        let Some(b) = e.boards.get(index) else {
            return std::ptr::null();
        };
        if kernel::pack(b, &mut e.upload).is_err() {
            return std::ptr::null();
        }
        e.upload.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pack_rows(index: usize, first: usize, count: usize) -> *const u8 {
    ENGINE.with_borrow_mut(|e| {
        let Some(b) = e.boards.get(index) else {
            return std::ptr::null();
        };
        if kernel::pack_rows(b, first, count, &mut e.upload).is_err() {
            return std::ptr::null();
        }
        e.upload.as_ptr()
    })
}
