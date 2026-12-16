use crate::protocol::NormalizedRect;

const GRID_COLS: usize = 16;
const GRID_ROWS: usize = 9;
const TILE_COUNT: usize = GRID_COLS * GRID_ROWS;

#[derive(Debug, Clone)]
pub struct DedupEvaluation {
    pub hash64: u64,
    pub changed_tiles: usize,
    pub changed_ratio: f32,
    pub dirty_box: Option<NormalizedRect>,
    pub is_first_frame: bool,
}

pub struct TileDeduplicator {
    prev_tiles: Option<[u64; TILE_COUNT]>,
    prev_dims: Option<(u32, u32)>,
}

impl TileDeduplicator {
    pub fn new() -> Self {
        Self {
            prev_tiles: None,
            prev_dims: None,
        }
    }

    pub fn reset(&mut self) {
        self.prev_tiles = None;
        self.prev_dims = None;
    }

    /// Evaluates a tightly-packed RGB24 buffer (width * height * 3 bytes) on a 16x9 tile grid.
    pub fn evaluate_rgb(&mut self, rgb: &[u8], width: u32, height: u32) -> DedupEvaluation {
        let mut tiles = [0u64; TILE_COUNT];
        let w = width as usize;
        let h = height as usize;

        if w == 0 || h == 0 || rgb.len() < w * h * 3 {
            return DedupEvaluation {
                hash64: 0,
                changed_tiles: 0,
                changed_ratio: 0.0,
                dirty_box: None,
                is_first_frame: self.prev_tiles.is_none(),
            };
        }

        // Sample every 2nd pixel in each tile for sub-millisecond hashing on 900p frames.
        for ty in 0..GRID_ROWS {
            let y0 = (ty * h) / GRID_ROWS;
            let y1 = (((ty + 1) * h) / GRID_ROWS).max(y0 + 1).min(h);
            for tx in 0..GRID_COLS {
                let x0 = (tx * w) / GRID_COLS;
                let x1 = (((tx + 1) * w) / GRID_COLS).max(x0 + 1).min(w);

                let mut hash: u64 = 0xcbf29ce484222325;
                let mut y = y0;
                while y < y1 {
                    let row_base = y * w * 3;
                    let mut x = x0;
                    while x < x1 {
                        let off = row_base + x * 3;
                        let px = ((rgb[off] as u64) << 16)
                            | ((rgb[off + 1] as u64) << 8)
                            | (rgb[off + 2] as u64);
                        hash ^= px;
                        hash = hash.wrapping_mul(0x100000001b3);
                        x += 2;
                    }
                    y += 2;
                }
                tiles[ty * GRID_COLS + tx] = hash;
            }
        }

        let mut frame_hash: u64 = 0xcbf29ce484222325;
        for &t in &tiles {
            frame_hash ^= t;
            frame_hash = frame_hash.wrapping_mul(0x100000001b3);
        }

        let is_first = self.prev_tiles.is_none() || self.prev_dims != Some((width, height));
        if is_first {
            self.prev_tiles = Some(tiles);
            self.prev_dims = Some((width, height));
            return DedupEvaluation {
                hash64: frame_hash,
                changed_tiles: TILE_COUNT,
                changed_ratio: 1.0,
                dirty_box: Some(NormalizedRect {
                    x: 0,
                    y: 0,
                    w: 1000,
                    h: 1000,
                }),
                is_first_frame: true,
            };
        }

        let prev = self.prev_tiles.as_ref().unwrap();
        let mut changed_tiles = 0usize;
        let mut min_tx = GRID_COLS;
        let mut min_ty = GRID_ROWS;
        let mut max_tx = 0usize;
        let mut max_ty = 0usize;

        for ty in 0..GRID_ROWS {
            for tx in 0..GRID_COLS {
                let idx = ty * GRID_COLS + tx;
                if tiles[idx] != prev[idx] {
                    changed_tiles += 1;
                    min_tx = min_tx.min(tx);
                    min_ty = min_ty.min(ty);
                    max_tx = max_tx.max(tx + 1);
                    max_ty = max_ty.max(ty + 1);
                }
            }
        }

        let dirty_box = if changed_tiles > 0 {
            let x = ((min_tx * 1000) / GRID_COLS) as u16;
            let y = ((min_ty * 1000) / GRID_ROWS) as u16;
            let x2 = ((max_tx * 1000) / GRID_COLS).min(1000) as u16;
            let y2 = ((max_ty * 1000) / GRID_ROWS).min(1000) as u16;
            Some(NormalizedRect {
                x,
                y,
                w: x2.saturating_sub(x).max(1),
                h: y2.saturating_sub(y).max(1),
            })
        } else {
            None
        };

        let changed_ratio = (changed_tiles as f32) / (TILE_COUNT as f32);
        self.prev_tiles = Some(tiles);
        self.prev_dims = Some((width, height));

        DedupEvaluation {
            hash64: frame_hash,
            changed_tiles,
            changed_ratio,
            dirty_box,
            is_first_frame: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_identical_and_changed_frames() {
        let mut dedup = TileDeduplicator::new();
        let mut buf = vec![32u8; 160 * 90 * 3];

        let first = dedup.evaluate_rgb(&buf, 160, 90);
        assert!(first.is_first_frame);
        assert_eq!(first.changed_tiles, TILE_COUNT);

        let same = dedup.evaluate_rgb(&buf, 160, 90);
        assert!(!same.is_first_frame);
        assert_eq!(same.changed_tiles, 0);
        assert!(same.dirty_box.is_none());

        // Modify pixels in top-left tile (0..10, 0..10)
        for y in 0..10 {
            for x in 0..10 {
                let off = (y * 160 + x) * 3;
                buf[off] = 250;
            }
        }
        let changed = dedup.evaluate_rgb(&buf, 160, 90);
        assert_eq!(changed.changed_tiles, 1);
        assert!(changed.changed_ratio > 0.0);
        let box_rect = changed.dirty_box.expect("dirty box");
        assert_eq!(box_rect.x, 0);
        assert_eq!(box_rect.y, 0);
    }
}
