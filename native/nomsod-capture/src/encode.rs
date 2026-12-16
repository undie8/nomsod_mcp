use jpeg_encoder::{ColorType, Encoder};

use crate::protocol::NormalizedRect;

/// Downscales a tightly-packed BGRA frame to RGB24 with height <= `max_height` (preserving aspect ratio).
pub fn bgra_to_resized_rgb(
    bgra: &[u8],
    src_w: u32,
    src_h: u32,
    max_height: u32,
) -> (Vec<u8>, u32, u32) {
    if src_w == 0 || src_h == 0 {
        return (Vec::new(), 0, 0);
    }

    let (dst_w, dst_h) = if max_height > 0 && src_h > max_height {
        let scale = (max_height as f64) / (src_h as f64);
        let w = ((src_w as f64) * scale).round().max(1.0) as u32;
        (w, max_height)
    } else {
        (src_w, src_h)
    };

    let mut rgb = vec![0u8; (dst_w as usize) * (dst_h as usize) * 3];

    if dst_w == src_w && dst_h == src_h {
        for (i, chunk) in bgra.chunks_exact(4).take((src_w * src_h) as usize).enumerate() {
            let off = i * 3;
            rgb[off] = chunk[2]; // R
            rgb[off + 1] = chunk[1]; // G
            rgb[off + 2] = chunk[0]; // B
        }
        return (rgb, dst_w, dst_h);
    }

    // Fast bilinear sampling for crisp UI text at ~900p with minimal CPU overhead.
    let x_ratio = (src_w as f32) / (dst_w as f32);
    let y_ratio = (src_h as f32) / (dst_h as f32);
    let sw = src_w as usize;
    let sh = src_h as usize;

    for dy in 0..(dst_h as usize) {
        let sy_f = (dy as f32 + 0.5) * y_ratio - 0.5;
        let sy0 = sy_f.max(0.0).floor() as usize;
        let sy1 = (sy0 + 1).min(sh - 1);
        let wy = (sy_f - sy0 as f32).clamp(0.0, 1.0);
        let row0 = sy0 * sw * 4;
        let row1 = sy1 * sw * 4;
        let dst_row = dy * (dst_w as usize) * 3;

        for dx in 0..(dst_w as usize) {
            let sx_f = (dx as f32 + 0.5) * x_ratio - 0.5;
            let sx0 = sx_f.max(0.0).floor() as usize;
            let sx1 = (sx0 + 1).min(sw - 1);
            let wx = (sx_f - sx0 as f32).clamp(0.0, 1.0);

            let p00 = row0 + sx0 * 4;
            let p10 = row0 + sx1 * 4;
            let p01 = row1 + sx0 * 4;
            let p11 = row1 + sx1 * 4;

            let w00 = (1.0 - wx) * (1.0 - wy);
            let w10 = wx * (1.0 - wy);
            let w01 = (1.0 - wx) * wy;
            let w11 = wx * wy;

            let dst_off = dst_row + dx * 3;
            // BGRA -> RGB
            rgb[dst_off] = (bgra[p00 + 2] as f32 * w00
                + bgra[p10 + 2] as f32 * w10
                + bgra[p01 + 2] as f32 * w01
                + bgra[p11 + 2] as f32 * w11) as u8;
            rgb[dst_off + 1] = (bgra[p00 + 1] as f32 * w00
                + bgra[p10 + 1] as f32 * w10
                + bgra[p01 + 1] as f32 * w01
                + bgra[p11 + 1] as f32 * w11) as u8;
            rgb[dst_off + 2] = (bgra[p00] as f32 * w00
                + bgra[p10] as f32 * w10
                + bgra[p01] as f32 * w01
                + bgra[p11] as f32 * w11) as u8;
        }
    }

    (rgb, dst_w, dst_h)
}

pub fn encode_rgb_to_jpeg(rgb: &[u8], width: u32, height: u32, quality: u8) -> Result<Vec<u8>, String> {
    let w = u16::try_from(width).map_err(|_| "image width exceeds u16".to_string())?;
    let h = u16::try_from(height).map_err(|_| "image height exceeds u16".to_string())?;
    let q = quality.clamp(20, 98);
    let mut out = Vec::with_capacity(((width as usize) * (height as usize)) / 8);
    let encoder = Encoder::new(&mut out, q);
    encoder
        .encode(rgb, w, h, ColorType::Rgb)
        .map_err(|e| format!("jpeg encode failed: {e}"))?;
    Ok(out)
}

pub fn crop_bgra_to_jpeg(
    bgra: &[u8],
    src_w: u32,
    src_h: u32,
    rect: NormalizedRect,
    quality: u8,
) -> Result<(Vec<u8>, u32, u32), String> {
    if src_w == 0 || src_h == 0 {
        return Err("empty source frame".to_string());
    }
    let x0 = ((rect.x.min(999) as u64 * src_w as u64) / 1000) as usize;
    let y0 = ((rect.y.min(999) as u64 * src_h as u64) / 1000) as usize;
    let cw = (((rect.w.max(1) as u64 * src_w as u64) / 1000).max(1) as usize)
        .min((src_w as usize).saturating_sub(x0));
    let ch = (((rect.h.max(1) as u64 * src_h as u64) / 1000).max(1) as usize)
        .min((src_h as usize).saturating_sub(y0));

    let mut rgb = vec![0u8; cw * ch * 3];
    for y in 0..ch {
        let src_row = (y0 + y) * (src_w as usize) * 4;
        let dst_row = y * cw * 3;
        for x in 0..cw {
            let s = src_row + (x0 + x) * 4;
            let d = dst_row + x * 3;
            rgb[d] = bgra[s + 2];
            rgb[d + 1] = bgra[s + 1];
            rgb[d + 2] = bgra[s];
        }
    }

    let jpeg = encode_rgb_to_jpeg(&rgb, cw as u32, ch as u32, quality)?;
    Ok((jpeg, cw as u32, ch as u32))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resizes_and_encodes_jpeg() {
        let bgra = vec![200u8; 320 * 180 * 4];
        let (rgb, w, h) = bgra_to_resized_rgb(&bgra, 320, 180, 90);
        assert_eq!((w, h), (160, 90));
        let jpeg = encode_rgb_to_jpeg(&rgb, w, h, 78).expect("jpeg");
        assert!(jpeg.len() > 100);
        assert_eq!(&jpeg[0..2], &[0xFF, 0xD8]); // JPEG SOI marker
    }
}
