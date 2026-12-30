#[path = "../../../../render-wasm/src/spbs/kernel.rs"]
mod kernel;
use kernel::{MAX_BOARD, MAX_SCRIPT, Receipt, pack, run};
use std::{env, fs, hint::black_box, time::Instant};

fn bench(mut f: impl FnMut()) {
    let mut times = [0.; 9];
    let mut runs = 1;
    loop {
        let start = Instant::now();
        for _ in 0..runs {
            f();
        }
        if start.elapsed().as_millis() >= 4 || runs >= 131072 {
            break;
        }
        runs *= 2;
    }
    for t in &mut times {
        let start = Instant::now();
        for _ in 0..runs {
            f();
        }
        *t = start.elapsed().as_secs_f64() * 1e6 / runs as f64;
    }
    times.sort_by(f64::total_cmp);
    print!(" {:.6}", times[4]);
}

fn main() {
    let args: Vec<_> = env::args().collect();
    let count: usize = args[1].parse().unwrap();
    assert!((1..=10).contains(&count));
    let file = fs::read("input").unwrap();
    assert!(file.len() <= MAX_BOARD);
    let mut out = Receipt::default();
    let start = Instant::now();
    let mut boards: Vec<_> = (0..count)
        .map(|i| {
            let mut b = file.clone();
            b[8..12].copy_from_slice(&(i as u32 + 1).to_le_bytes());
            b
        })
        .collect();
    print!("{}", start.elapsed().as_secs_f64() * 1e6);
    let mut upload = Vec::new();
    for name in ["read", "sum", "hidden", "single", "move", "pack"] {
        if name == "pack" {
            bench(|| {
                for b in &boards {
                    pack(black_box(b), &mut upload).unwrap();
                    black_box(&upload);
                }
            });
            fs::write("native.batch", &upload).unwrap();
            continue;
        }
        let mut s = fs::read(name).unwrap();
        assert!(s.len() <= MAX_SCRIPT);
        let edits = matches!(name, "single" | "move");
        let limit = if name == "read" || name == "single" {
            1
        } else {
            count
        };
        let mut sign = 1.0f64;
        let mut last = 0.;
        bench(|| {
            let mut value = 0.;
            for b in &mut boards[..limit] {
                s[8..16].copy_from_slice(&b[8..16]);
                if edits {
                    s[28..36].copy_from_slice(&sign.to_le_bytes());
                }
                run(black_box(b), black_box(&s), &mut out).unwrap();
                value += if edits {
                    out.changed as f64
                } else {
                    out.values[0]
                };
            }
            last = black_box(value);
            sign = -sign;
        });
        let rows = (file.len() - 20) / 40;
        let expected = match name {
            "read" => 16,
            "sum" => 16 * rows * count,
            "hidden" => rows.div_ceil(11) * count,
            "single" => 1,
            _ => rows * count,
        };
        assert_eq!(last, expected as f64);
        if edits && sign < 0. {
            for b in &mut boards[..limit] {
                s[8..16].copy_from_slice(&b[8..16]);
                s[28..36].copy_from_slice(&sign.to_le_bytes());
                run(b, &s, &mut out).unwrap();
            }
        }
    }
    for b in boards {
        assert_eq!(&b[20..], &file[20..]);
    }
    println!();
}
