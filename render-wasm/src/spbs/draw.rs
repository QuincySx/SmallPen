//! Feature-gated (`spbs-direct`) direct column drawing engine (Approach D).
//!
//! Renders eligible flat SPBS boards directly from resident aligned `f32`
//! geometry caches and per-row solid ARGB / visibility arrays onto a persistent
//! CPU Skia raster surface with dirty-rect incremental repaint, plus fast PNG
//! (`png-fast` / `png-store`) and raw RGBA (`rgba`) encoders.

use macros::wasm_error;
use skia_safe as skia;

use crate::error::{Error, Result};
use crate::mem;
use crate::render::raster::RasterFormat;
use crate::spbs::kernel::ROW_FLAG_VISIBLE;
use crate::spbs::SpbsSession;
use crate::with_state;

pub(crate) const DIRECT_FORMAT_PNG: u32 = 0;
pub(crate) const DIRECT_FORMAT_JPEG: u32 = 1;
pub(crate) const DIRECT_FORMAT_WEBP: u32 = 2;
pub(crate) const DIRECT_FORMAT_PNG_FAST: u32 = 3;
pub(crate) const DIRECT_FORMAT_PNG_STORE: u32 = 4;
pub(crate) const DIRECT_FORMAT_RGBA: u32 = 5;

/// Persistent CPU raster surface and incremental dirty-rect tracker for a
/// resident SPBS direct-draw session.
pub(crate) struct ResidentSurface {
    pub surface: skia::Surface,
    pub width: i32,
    pub height: i32,
    pub scale: f32,
    pub bounds: skia::Rect,
    pub clear_color: skia::Color,
    pub dirty_rect: Option<skia::Rect>,
    pub full_dirty: bool,
}

impl ResidentSurface {
    pub fn mark_full_dirty(&mut self) {
        self.full_dirty = true;
        self.dirty_rect = None;
    }

    pub fn mark_dirty_rect(&mut self, rect: skia::Rect) {
        if self.full_dirty {
            return;
        }
        self.dirty_rect = Some(match self.dirty_rect {
            Some(prev) => skia::Rect::join2(prev, rect),
            None => rect,
        });
    }
}

fn clear_color_for_format(format: u32) -> Result<skia::Color> {
    match format {
        DIRECT_FORMAT_PNG
        | DIRECT_FORMAT_WEBP
        | DIRECT_FORMAT_PNG_FAST
        | DIRECT_FORMAT_PNG_STORE
        | DIRECT_FORMAT_RGBA => Ok(skia::Color::TRANSPARENT),
        DIRECT_FORMAT_JPEG => Ok(skia::Color::WHITE),
        _ => Err(Error::CriticalError(format!(
            "Unknown direct SPBS raster format: {format}"
        ))),
    }
}

fn draw_rows_in_rect(
    canvas: &skia::Canvas,
    session: &SpbsSession,
    cull_rect: Option<skia::Rect>,
    clear_color: skia::Color,
    clip_device: Option<skia::IRect>,
    scale: f32,
    bounds: skia::Rect,
) -> usize {
    let root_rect = session.root_rect;
    let mut drawn_count = 0usize;

    canvas.save();
    if let Some(dev_clip) = clip_device {
        canvas.clip_irect(dev_clip, skia::ClipOp::Intersect);
    }
    canvas.clear(clear_color);
    canvas.scale((scale, scale));
    canvas.translate((-bounds.left(), -bounds.top()));

    if session.root.clip_content {
        canvas.clip_rect(root_rect, skia::ClipOp::Intersect, true);
    }

    let mut paint = skia::Paint::default();
    paint.set_anti_alias(true);

    if let Some(argb) = session.root.fill_argb {
        paint.set_color(skia::Color::new(argb));
        canvas.draw_rect(root_rect, &paint);
    }

    if let Some(cull) = cull_rect {
        let margin = 0.5 / scale.max(0.01);
        let cull_l = cull.left() - margin;
        let cull_t = cull.top() - margin;
        let cull_r = cull.right() + margin;
        let cull_b = cull.bottom() + margin;

        let n = session.row_count;
        let rx1 = &session.rx1;
        let ry1 = &session.ry1;
        let rx2 = &session.rx2;
        let ry2 = &session.ry2;
        let ops = &session.row_opacity;
        let argbs = &session.row_argbs;
        let flags = &session.row_flags;

        for row in 0..n {
            if (flags[row] & ROW_FLAG_VISIBLE) == 0 {
                continue;
            }
            let op_f32 = ops[row];
            if op_f32 <= 0.0 {
                continue;
            }
            let x1 = rx1[row];
            let x2 = rx2[row];
            if x2 <= cull_l || x1 >= cull_r {
                continue;
            }
            let y1 = ry1[row];
            let y2 = ry2[row];
            if y2 <= cull_t || y1 >= cull_b {
                continue;
            }

            let rect = skia::Rect::from_ltrb(x1, y1, x2, y2);
            paint.set_color(skia::Color::new(argbs[row]));
            if op_f32 >= 1.0 {
                canvas.draw_rect(rect, &paint);
            } else {
                // Match `vector.rs` `render_leaf` layer compositing bit-for-bit.
                let mut layer_paint = skia::Paint::default();
                layer_paint.set_alpha_f(op_f32);
                let layer_rec = skia::canvas::SaveLayerRec::default()
                    .bounds(&rect)
                    .paint(&layer_paint);
                canvas.save_layer(&layer_rec);
                canvas.draw_rect(rect, &paint);
                canvas.restore();
            }
            drawn_count += 1;
        }
    }

    canvas.restore();
    drawn_count
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320u32 & mask);
        }
    }
    !crc
}

fn write_png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let c = crc32(&out[start..]);
    out.extend_from_slice(&c.to_be_bytes());
}

fn adler32(data: &[u8]) -> u32 {
    const MOD: u32 = 65521;
    let mut s1 = 1u32;
    let mut s2 = 0u32;
    for chunk in data.chunks(5552) {
        for &b in chunk {
            s1 += b as u32;
            s2 += s1;
        }
        s1 %= MOD;
        s2 %= MOD;
    }
    (s2 << 16) | s1
}

fn zlib_stored(raw: &[u8]) -> Vec<u8> {
    const MAX_BLOCK: usize = 65535;
    let blocks = raw.len().div_ceil(MAX_BLOCK).max(1);
    let mut out = Vec::with_capacity(2 + raw.len() + blocks * 5 + 4);
    out.push(0x78);
    out.push(0x01);
    if raw.is_empty() {
        out.extend_from_slice(&[0x01, 0x00, 0x00, 0xff, 0xff]);
    } else {
        let mut off = 0usize;
        while off < raw.len() {
            let len = (raw.len() - off).min(MAX_BLOCK);
            let is_final = u8::from(off + len == raw.len());
            let len16 = len as u16;
            let nlen16 = !len16;
            out.push(is_final);
            out.extend_from_slice(&len16.to_le_bytes());
            out.extend_from_slice(&nlen16.to_le_bytes());
            out.extend_from_slice(&raw[off..off + len]);
            off += len;
        }
    }
    out.extend_from_slice(&adler32(raw).to_be_bytes());
    out
}

fn read_unpremul_rgba(surface: &mut skia::Surface, width: i32, height: i32) -> Result<Vec<u8>> {
    let w = width as usize;
    let h = height as usize;
    let row_bytes = w * 4;
    let mut pixels = vec![0u8; row_bytes * h];
    let info = skia::ImageInfo::new(
        (width, height),
        skia::ColorType::RGBA8888,
        skia::AlphaType::Unpremul,
        None,
    );
    if !surface.read_pixels(&info, &mut pixels, row_bytes, (0, 0)) {
        return Err(Error::CriticalError(
            "Failed to read RGBA pixels from direct SPBS surface".to_string(),
        ));
    }
    Ok(pixels)
}

fn encode_png_store_from_rgba(rgba: &[u8], width: i32, height: i32) -> Vec<u8> {
    let w = width as usize;
    let h = height as usize;
    let row_bytes = w * 4;
    let mut scanlines = Vec::with_capacity(h * (row_bytes + 1));
    for y in 0..h {
        scanlines.push(0u8); // Filter type 0 (None)
        let off = y * row_bytes;
        scanlines.extend_from_slice(&rgba[off..off + row_bytes]);
    }

    let idat = zlib_stored(&scanlines);

    let mut out = Vec::with_capacity(64 + idat.len());
    out.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&(width as u32).to_be_bytes());
    ihdr[4..8].copy_from_slice(&(height as u32).to_be_bytes());
    ihdr[8] = 8; // 8-bit depth
    ihdr[9] = 6; // RGBA color type
    write_png_chunk(&mut out, b"IHDR", &ihdr);
    write_png_chunk(&mut out, b"IDAT", &idat);
    write_png_chunk(&mut out, b"IEND", &[]);
    out
}

/// Renders the resident SPBS session onto its persistent CPU surface (with
/// dirty-rect incremental repaint when geometry/viewport allow) and encodes to
/// the requested output format.
pub(crate) fn render_session_direct(
    session: &mut SpbsSession,
    scale: f32,
    format: u32,
    view_override: Option<skia::Rect>,
) -> Result<(Vec<u8>, i32, i32, usize)> {
    let root_rect = session.root_rect;
    let bounds = view_override.unwrap_or(root_rect);

    let width = (bounds.width() * scale).ceil() as i32;
    let height = (bounds.height() * scale).ceil() as i32;
    if width <= 0 || height <= 0 {
        return Ok((Vec::new(), 0, 0, 0));
    }

    let clear_color = clear_color_for_format(format)?;
    let full_cull = if session.root.clip_content {
        let mut c = bounds;
        c.intersect(root_rect).then_some(c)
    } else {
        Some(bounds)
    };

    let reusable = session.resident_surface.as_ref().is_some_and(|rs| {
        rs.width == width
            && rs.height == height
            && rs.scale == scale
            && rs.bounds == bounds
            && rs.clear_color == clear_color
    });

    if !reusable {
        let surface = skia::surfaces::raster_n32_premul((width, height)).ok_or_else(|| {
            Error::CriticalError("Failed to create direct SPBS raster surface".to_string())
        })?;
        session.resident_surface = Some(ResidentSurface {
            surface,
            width,
            height,
            scale,
            bounds,
            clear_color,
            dirty_rect: None,
            full_dirty: true,
        });
    }

    let (full_dirty, dirty_rect) = {
        let rs = session.resident_surface.as_ref().unwrap();
        (rs.full_dirty, rs.dirty_rect)
    };

    let mut rs = session.resident_surface.take().unwrap();
    let drawn_count = if full_dirty {
        draw_rows_in_rect(
            rs.surface.canvas(),
            session,
            full_cull,
            clear_color,
            None,
            scale,
            bounds,
        )
    } else if let Some(dr) = dirty_rect {
        // Snap dirty rect outward by 2 device pixels for exact AA parity.
        let pad_px = 2.0f32;
        let dl = (((dr.left() - bounds.left()) * scale).floor() - pad_px).max(0.0) as i32;
        let dt = (((dr.top() - bounds.top()) * scale).floor() - pad_px).max(0.0) as i32;
        let dr_x =
            (((dr.right() - bounds.left()) * scale).ceil() + pad_px).min(width as f32) as i32;
        let db = (((dr.bottom() - bounds.top()) * scale).ceil() + pad_px).min(height as f32) as i32;

        if dr_x <= dl || db <= dt {
            0
        } else {
            let dirty_area = (dr_x - dl) as i64 * (db - dt) as i64;
            let total_area = width as i64 * height as i64;
            if dirty_area * 4 >= total_area * 3 {
                draw_rows_in_rect(
                    rs.surface.canvas(),
                    session,
                    full_cull,
                    clear_color,
                    None,
                    scale,
                    bounds,
                )
            } else {
                let dev_clip = skia::IRect::from_ltrb(dl, dt, dr_x, db);
                let doc_dirty = skia::Rect::from_ltrb(
                    bounds.left() + dl as f32 / scale,
                    bounds.top() + dt as f32 / scale,
                    bounds.left() + dr_x as f32 / scale,
                    bounds.top() + db as f32 / scale,
                );
                let partial_cull = full_cull.and_then(|mut c| c.intersect(doc_dirty).then_some(c));
                draw_rows_in_rect(
                    rs.surface.canvas(),
                    session,
                    partial_cull,
                    clear_color,
                    Some(dev_clip),
                    scale,
                    bounds,
                )
            }
        }
    } else {
        0
    };

    rs.full_dirty = false;
    rs.dirty_rect = None;

    let bytes = match format {
        DIRECT_FORMAT_PNG | DIRECT_FORMAT_JPEG | DIRECT_FORMAT_WEBP => {
            let rf = RasterFormat::from_u32(format)?;
            let data = rs
                .surface
                .image_snapshot()
                .encode(
                    None::<&mut skia::gpu::DirectContext>,
                    rf.encoded(),
                    rf.quality(),
                )
                .ok_or_else(|| Error::CriticalError(format!("{rf:?} encode failed")))?;
            data.as_bytes().to_vec()
        }
        DIRECT_FORMAT_PNG_FAST => {
            let img = rs.surface.image_snapshot();
            let mut opts = skia::png_encoder::Options::default();
            opts.filter_flags = skia::png_encoder::FilterFlag::SUB;
            opts.z_lib_level = 1;
            let data = skia::png_encoder::encode_image(None, &img, &opts)
                .ok_or_else(|| Error::CriticalError("Fast PNG encode failed".to_string()))?;
            data.as_bytes().to_vec()
        }
        DIRECT_FORMAT_PNG_STORE => {
            let rgba = read_unpremul_rgba(&mut rs.surface, width, height)?;
            encode_png_store_from_rgba(&rgba, width, height)
        }
        DIRECT_FORMAT_RGBA => read_unpremul_rgba(&mut rs.surface, width, height)?,
        _ => {
            session.resident_surface = Some(rs);
            return Err(Error::CriticalError(format!(
                "Unknown direct SPBS raster format: {format}"
            )));
        }
    };

    session.resident_surface = Some(rs);
    Ok((bytes, width, height, drawn_count))
}

/// Direct-column CPU raster export for the active resident SPBS session.
/// Pass `NaN` for `view_x/y/w/h` to use the root frame bounds.
/// `format`: 0=png (Skia), 1=jpeg, 2=webp, 3=png-fast (zlib level 1),
///           4=png-store (uncompressed valid PNG), 5=rgba (raw unpremul RGBA).
/// Returns `[len u32][width u32][height u32][encoded bytes]` via the standard
/// byte transfer slot.
#[no_mangle]
#[wasm_error]
pub extern "C" fn spbs_render_direct_raster(
    scale: f32,
    format: u32,
    view_x: f32,
    view_y: f32,
    view_w: f32,
    view_h: f32,
) -> Result<*mut u8> {
    if !scale.is_finite() || scale <= 0.0 {
        return Err(Error::CriticalError(
            "Scale is not finite/positive".to_string(),
        ));
    }
    let _ = clear_color_for_format(format)?;
    let view_override = if view_x.is_finite()
        && view_y.is_finite()
        && view_w.is_finite()
        && view_h.is_finite()
        && view_w > 0.0
        && view_h > 0.0
    {
        Some(skia::Rect::from_xywh(view_x, view_y, view_w, view_h))
    } else {
        None
    };

    with_state!(state, {
        let Some(mut session) = state.spbs.take() else {
            return Err(Error::RecoverableError(
                "spbs_direct: no active SPBS session".to_string(),
            ));
        };
        let res = render_session_direct(&mut session, scale, format, view_override);
        let (data, width, height, drawn) = match res {
            Ok(v) => {
                session.last_drawn_rows = v.3 as u32;
                state.spbs = Some(session);
                v
            }
            Err(e) => {
                state.spbs = Some(session);
                return Err(e);
            }
        };
        let _ = drawn;
        let len = data.len() as u32;
        let mut buf = Vec::with_capacity(12 + data.len());
        buf.extend_from_slice(&len.to_le_bytes());
        buf.extend_from_slice(&width.to_le_bytes());
        buf.extend_from_slice(&height.to_le_bytes());
        buf.extend_from_slice(&data);
        Ok(mem::write_bytes(buf))
    })
}

/// Reports the number of rows drawn (post-culling / post-dirty-rect) on the
/// last direct raster call.
#[no_mangle]
#[wasm_error]
pub extern "C" fn spbs_last_drawn_rows() -> Result<u32> {
    with_state!(state, {
        Ok(state.spbs.as_ref().map_or(0, |s| s.last_drawn_rows))
    })
}

/// Reports approximate bytes held by the resident SPBS session (columns + UUID
/// table + ARGB fills + flags + f32 draw cache).
#[no_mangle]
#[wasm_error]
pub extern "C" fn spbs_resident_bytes() -> Result<u32> {
    with_state!(state, {
        Ok(state.spbs.as_ref().map_or(0, |s| {
            (s.board_bytes.len()
                + s.row_uuids.len() * 16
                + s.row_argbs.len() * 4
                + s.row_flags.len() * 4
                + s.rx1.len() * 20) as u32
        }))
    })
}
