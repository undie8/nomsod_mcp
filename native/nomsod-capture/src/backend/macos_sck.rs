use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use screencapturekit::cm::{CMSampleBufferExt, CMTime};
use screencapturekit::cv::CVPixelBufferLockFlags;
use screencapturekit::prelude::*;

use crate::backend::CaptureEvent;
use crate::protocol::MonitorInfo;

pub fn init_dpi_awareness() {
    // macOS ScreenCaptureKit works natively in display point / pixel coordinates.
}

pub fn list_monitors() -> Result<Vec<MonitorInfo>, String> {
    let content = SCShareableContent::get()
        .map_err(|e| format!("ScreenCaptureKit list_monitors failed (check Screen Recording permission): {e}"))?;
    let displays = content.displays();
    let mut monitors = Vec::with_capacity(displays.len());

    for (index, d) in displays.into_iter().enumerate() {
        let f = d.frame();
        let left = f.origin.x.round() as i32;
        let top = f.origin.y.round() as i32;
        let width = d.width().max(1);
        let height = d.height().max(1);

        monitors.push(MonitorInfo {
            index,
            device_name: format!("display-{}", d.display_id()),
            left,
            top,
            width,
            height,
            is_primary: left == 0 && top == 0,
        });
    }

    Ok(monitors)
}

struct IncomingFrame {
    width: u32,
    height: u32,
    bgra: Vec<u8>,
}

struct Mailbox {
    latest: Mutex<Option<IncomingFrame>>,
    cv: Condvar,
}

impl Mailbox {
    fn new() -> Self {
        Self {
            latest: Mutex::new(None),
            cv: Condvar::new(),
        }
    }

    fn deliver(&self, frame: IncomingFrame) {
        if let Ok(mut guard) = self.latest.lock() {
            *guard = Some(frame);
            self.cv.notify_one();
        }
    }

    fn take_timeout(&self, timeout: Duration) -> Option<IncomingFrame> {
        let deadline = Instant::now() + timeout;
        let mut guard = self.latest.lock().ok()?;
        loop {
            if let Some(frame) = guard.take() {
                return Some(frame);
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let (next_guard, wait_res) = self.cv.wait_timeout(guard, deadline - now).ok()?;
            guard = next_guard;
            if wait_res.timed_out() {
                return guard.take();
            }
        }
    }
}

pub struct SckCapturer {
    stream: SCStream,
    mailbox: Arc<Mailbox>,
    bgra_buf: Vec<u8>,
}

impl SckCapturer {
    pub fn new(display_index: usize) -> Result<Self, String> {
        let content = SCShareableContent::get()
            .map_err(|e| format!("ScreenCaptureKit get shareable content failed: {e}"))?;
        let displays = content.displays();
        let display = displays
            .into_iter()
            .nth(display_index)
            .ok_or_else(|| format!("macOS display index {display_index} not found"))?;

        let width = display.width().max(1);
        let height = display.height().max(1);

        let filter = SCContentFilter::create()
            .with_display(&display)
            .with_excluding_windows(&[])
            .build()
            .map_err(|e| format!("SCContentFilter build failed: {e}"))?;

        // Capture at display logical dimensions in BGRA at up to 10 FPS;
        // GPU downscales Retina 2x -> 1x before handing IOSurface to CPU.
        let min_interval = CMTime::new(1, 10);
        let config = SCStreamConfiguration::new()
            .with_width(width)
            .with_height(height)
            .with_pixel_format(PixelFormat::BGRA)
            .with_shows_cursor(true)
            .with_minimum_frame_interval(&min_interval);

        let mailbox = Arc::new(Mailbox::new());
        let mailbox_cb = Arc::clone(&mailbox);

        let mut stream = SCStream::new(&filter, &config)
            .map_err(|e| format!("SCStream::new failed: {e}"))?;

        stream
            .add_output_handler(
                move |sample: CMSampleBuffer, of_type: SCStreamOutputType| {
                    if !matches!(of_type, SCStreamOutputType::Screen) {
                        return;
                    }
                    let Some(pixel_buffer) = sample.pixel_buffer() else {
                        return;
                    };
                    let Ok(guard) = pixel_buffer.lock(CVPixelBufferLockFlags::READ_ONLY) else {
                        return;
                    };

                    let w = guard.width();
                    let h = guard.height();
                    let bpr = guard.bytes_per_row();
                    if w == 0 || h == 0 || bpr < w * 4 {
                        return;
                    }
                    let Some(src) = (unsafe { guard.as_slice() }) else {
                        return;
                    };

                    let row_bytes = w * 4;
                    let total_bytes = row_bytes * h;
                    let mut bgra = vec![0u8; total_bytes];
                    if bpr == row_bytes && src.len() >= total_bytes {
                        bgra.copy_from_slice(&src[..total_bytes]);
                    } else {
                        for y in 0..h {
                            let s_off = y * bpr;
                            let d_off = y * row_bytes;
                            if s_off + row_bytes <= src.len() {
                                bgra[d_off..d_off + row_bytes]
                                    .copy_from_slice(&src[s_off..s_off + row_bytes]);
                            }
                        }
                    }

                    mailbox_cb.deliver(IncomingFrame {
                        width: w as u32,
                        height: h as u32,
                        bgra,
                    });
                },
                SCStreamOutputType::Screen,
            )
            .map_err(|e| format!("SCStream add_output_handler failed: {e}"))?;

        stream
            .start_capture()
            .map_err(|e| format!("SCStream start_capture failed: {e}"))?;

        Ok(Self {
            stream,
            mailbox,
            bgra_buf: Vec::new(),
        })
    }

    pub fn poll_frame(&mut self, timeout_ms: u32) -> Result<CaptureEvent<'_>, String> {
        let timeout = Duration::from_millis(timeout_ms as u64);
        match self.mailbox.take_timeout(timeout) {
            Some(frame) => {
                self.bgra_buf = frame.bgra;
                Ok(CaptureEvent::Frame {
                    width: frame.width,
                    height: frame.height,
                    bgra: &self.bgra_buf,
                    dirty_box: None,
                    dirty_rect_count: 0,
                })
            }
            None => Ok(CaptureEvent::Unchanged),
        }
    }
}

impl Drop for SckCapturer {
    fn drop(&mut self) {
        let _ = self.stream.stop_capture();
    }
}
