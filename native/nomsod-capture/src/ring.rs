use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::protocol::NormalizedRect;

#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub seq: u64,
    pub captured_at_ms: u64,
    pub display_index: usize,
    pub width: u32,
    pub height: u32,
    pub original_width: u32,
    pub original_height: u32,
    pub hash64: u64,
    pub changed_tiles: usize,
    pub changed_ratio: f32,
    pub dirty_rect_count: usize,
    pub dirty_box: Option<NormalizedRect>,
    pub jpeg_bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct RawFrameSnapshot {
    pub seq: u64,
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
}

struct RingState {
    next_seq: u64,
    frames: VecDeque<Arc<CapturedFrame>>,
    latest_raw: Option<Arc<RawFrameSnapshot>>,
    reset_count: u64,
}

pub struct FrameRingBuffer {
    capacity: usize,
    state: Mutex<RingState>,
    changed_cv: Condvar,
}

impl FrameRingBuffer {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            state: Mutex::new(RingState {
                next_seq: 1,
                frames: VecDeque::with_capacity(capacity.max(1)),
                latest_raw: None,
                reset_count: 0,
            }),
            changed_cv: Condvar::new(),
        }
    }

    pub fn push(
        &self,
        display_index: usize,
        width: u32,
        height: u32,
        original_width: u32,
        original_height: u32,
        hash64: u64,
        changed_tiles: usize,
        changed_ratio: f32,
        dirty_rect_count: usize,
        dirty_box: Option<NormalizedRect>,
        jpeg_bytes: Vec<u8>,
        raw_bgra: Option<Vec<u8>>,
    ) -> Arc<CapturedFrame> {
        let mut guard = self.state.lock().unwrap();
        let seq = guard.next_seq;
        guard.next_seq += 1;

        let captured_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let frame = Arc::new(CapturedFrame {
            seq,
            captured_at_ms,
            display_index,
            width,
            height,
            original_width,
            original_height,
            hash64,
            changed_tiles,
            changed_ratio,
            dirty_rect_count,
            dirty_box,
            jpeg_bytes,
        });

        if guard.frames.len() >= self.capacity {
            guard.frames.pop_front();
        }
        guard.frames.push_back(Arc::clone(&frame));

        if let Some(bgra) = raw_bgra {
            guard.latest_raw = Some(Arc::new(RawFrameSnapshot {
                seq,
                width: original_width,
                height: original_height,
                bgra,
            }));
        }

        self.changed_cv.notify_all();
        frame
    }

    pub fn record_session_reset(&self) {
        let mut guard = self.state.lock().unwrap();
        guard.reset_count += 1;
        self.changed_cv.notify_all();
    }

    pub fn latest(&self) -> Option<Arc<CapturedFrame>> {
        let guard = self.state.lock().unwrap();
        guard.frames.back().cloned()
    }

    pub fn latest_raw(&self) -> Option<Arc<RawFrameSnapshot>> {
        let guard = self.state.lock().unwrap();
        guard.latest_raw.clone()
    }

    pub fn stats(&self) -> (u64, usize, u64) {
        let guard = self.state.lock().unwrap();
        let latest_seq = guard.frames.back().map(|f| f.seq).unwrap_or(0);
        (latest_seq, guard.frames.len(), guard.reset_count)
    }

    /// Blocks until a frame with `seq > since_seq` (and `changed_ratio >= min_change_ratio`) arrives,
    /// or until `timeout` elapses.
    pub fn wait_for_change(
        &self,
        since_seq: u64,
        timeout: Duration,
        min_change_ratio: f32,
    ) -> Option<Arc<CapturedFrame>> {
        let deadline = Instant::now() + timeout;
        let mut guard = self.state.lock().unwrap();

        loop {
            if let Some(frame) = guard.frames.back() {
                if frame.seq > since_seq && frame.changed_ratio >= min_change_ratio {
                    return Some(Arc::clone(frame));
                }
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let remaining = deadline - now;
            let (next_guard, wait_res) = self.changed_cv.wait_timeout(guard, remaining).unwrap();
            guard = next_guard;
            if wait_res.timed_out() {
                if let Some(frame) = guard.frames.back() {
                    if frame.seq > since_seq && frame.changed_ratio >= min_change_ratio {
                        return Some(Arc::clone(frame));
                    }
                }
                return None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn ring_buffer_evicts_and_wakes_waiter() {
        let ring = Arc::new(FrameRingBuffer::new(2));
        ring.push(0, 100, 100, 100, 100, 1, 10, 0.5, 1, None, vec![1, 2], None);
        ring.push(0, 100, 100, 100, 100, 2, 10, 0.5, 1, None, vec![3, 4], None);
        ring.push(0, 100, 100, 100, 100, 3, 10, 0.5, 1, None, vec![5, 6], None);

        let (seq, len, _) = ring.stats();
        assert_eq!(seq, 3);
        assert_eq!(len, 2);

        let ring_clone = Arc::clone(&ring);
        let handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(25));
            ring_clone.push(0, 100, 100, 100, 100, 4, 20, 0.2, 2, None, vec![7, 8], None);
        });

        let waited = ring
            .wait_for_change(3, Duration::from_millis(500), 0.1)
            .expect("should wake on seq 4");
        assert_eq!(waited.seq, 4);
        handle.join().unwrap();
    }
}
