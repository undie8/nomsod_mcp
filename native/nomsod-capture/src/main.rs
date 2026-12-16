mod backend;
mod dedup;
mod encode;
mod protocol;
mod ring;

use std::io::{self, BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::json;

use crate::backend::{backend_name, init_dpi_awareness, list_monitors_string_err, CaptureEvent, PlatformCapturer};
use crate::dedup::TileDeduplicator;
use crate::encode::{bgra_to_resized_rgb, crop_bgra_to_jpeg, encode_rgb_to_jpeg};
use crate::protocol::{Command, RequestEnvelope, ResponseEnvelope};
use crate::ring::{CapturedFrame, FrameRingBuffer};

const VERSION: &str = env!("CARGO_PKG_VERSION");

struct StreamHandle {
    display_index: usize,
    stop: Arc<AtomicBool>,
    burst_until_ms: Arc<AtomicU64>,
    ring: Arc<FrameRingBuffer>,
    thread: Option<JoinHandle<()>>,
}

impl StreamHandle {
    fn stop_and_join(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for StreamHandle {
    fn drop(&mut self) {
        self.stop_and_join();
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn frame_to_json(frame: &CapturedFrame, include_image: bool) -> serde_json::Value {
    let mut obj = json!({
        "changed": true,
        "seq": frame.seq,
        "capturedAtMs": frame.captured_at_ms,
        "displayIndex": frame.display_index,
        "width": frame.width,
        "height": frame.height,
        "originalWidth": frame.original_width,
        "originalHeight": frame.original_height,
        "hash64": format!("{:016x}", frame.hash64),
        "changedTiles": frame.changed_tiles,
        "changedRatio": frame.changed_ratio,
        "dirtyRectCount": frame.dirty_rect_count,
        "dirtyBox": frame.dirty_box,
        "jpegBytes": frame.jpeg_bytes.len(),
        "mimeType": "image/jpeg"
    });
    if include_image {
        obj["imageBase64"] = json!(BASE64.encode(&frame.jpeg_bytes));
    }
    obj
}

fn start_capture_stream(
    display_index: usize,
    max_height: u32,
    jpeg_quality: u8,
    idle_fps: f32,
    burst_fps: f32,
    min_change_ratio: f32,
) -> Result<StreamHandle, String> {
    // Initialize capturer on caller thread first so invalid displayIndex fails immediately.
    let mut capturer = PlatformCapturer::new(display_index).map_err(|e| e.to_string())?;
    let stop = Arc::new(AtomicBool::new(false));
    let burst_until_ms = Arc::new(AtomicU64::new(0));
    let ring = Arc::new(FrameRingBuffer::new(6));

    let stop_bg = Arc::clone(&stop);
    let burst_bg = Arc::clone(&burst_until_ms);
    let ring_bg = Arc::clone(&ring);

    let idle_interval = Duration::from_secs_f32(1.0 / idle_fps.clamp(0.5, 30.0));
    let burst_interval = Duration::from_secs_f32(1.0 / burst_fps.clamp(1.0, 30.0));
    let min_ratio = min_change_ratio.clamp(0.0, 1.0);

    let thread = thread::spawn(move || {
        let mut dedup = TileDeduplicator::new();

        while !stop_bg.load(Ordering::Relaxed) {
            let loop_start = Instant::now();
            let in_burst = now_ms() < burst_bg.load(Ordering::Relaxed);
            let target_interval = if in_burst { burst_interval } else { idle_interval };
            let poll_timeout_ms = target_interval.as_millis().clamp(16, 250) as u32;

            match capturer.poll_frame(poll_timeout_ms) {
                Ok(CaptureEvent::Unchanged) => {}
                Ok(CaptureEvent::SessionReset) => {
                    dedup.reset();
                    ring_bg.record_session_reset();
                }
                Ok(CaptureEvent::Frame {
                    width,
                    height,
                    bgra,
                    dirty_box: hw_dirty_box,
                    dirty_rect_count,
                }) => {
                    let (rgb, out_w, out_h) = bgra_to_resized_rgb(bgra, width, height, max_height);
                    let eval = dedup.evaluate_rgb(&rgb, out_w, out_h);

                    if eval.is_first_frame || eval.changed_ratio >= min_ratio {
                        if let Ok(jpeg) = encode_rgb_to_jpeg(&rgb, out_w, out_h, jpeg_quality) {
                            let dirty_box = hw_dirty_box.or(eval.dirty_box);
                            ring_bg.push(
                                display_index,
                                out_w,
                                out_h,
                                width,
                                height,
                                eval.hash64,
                                eval.changed_tiles,
                                eval.changed_ratio,
                                dirty_rect_count,
                                dirty_box,
                                jpeg,
                                Some(bgra.to_vec()),
                            );
                        }
                    }
                }
                Err(_) => {
                    thread::sleep(Duration::from_millis(100));
                }
            }

            let elapsed = loop_start.elapsed();
            if elapsed < target_interval {
                let remaining = target_interval - elapsed;
                let step = Duration::from_millis(25);
                let mut slept = Duration::ZERO;
                while slept < remaining && !stop_bg.load(Ordering::Relaxed) {
                    let chunk = (remaining - slept).min(step);
                    thread::sleep(chunk);
                    slept += chunk;
                }
            }
        }
    });

    Ok(StreamHandle {
        display_index,
        stop,
        burst_until_ms,
        ring,
        thread: Some(thread),
    })
}

fn version_payload() -> serde_json::Value {
    json!({
        "version": VERSION,
        "backend": backend_name(),
        "capabilities": [
            "persistent_stream",
            "delta_dedup",
            "ring_buffer",
            "wait_for_change",
            "crop_latest",
            "multi_monitor"
        ]
    })
}

fn run_daemon() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    let mut stream: Option<StreamHandle> = None;

    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let req: RequestEnvelope = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                let resp = ResponseEnvelope::err(0, format!("invalid request JSON: {e}"));
                let _ = writeln!(out, "{}", serde_json::to_string(&resp).unwrap());
                let _ = out.flush();
                continue;
            }
        };

        let mut should_exit = false;
        let resp = match req.command {
            Command::Version => ResponseEnvelope::ok(req.id, version_payload()),
            Command::ListMonitors => match list_monitors_string_err() {
                Ok(monitors) => ResponseEnvelope::ok(req.id, json!({ "monitors": monitors })),
                Err(e) => ResponseEnvelope::err(req.id, e),
            },
            Command::Status => {
                if let Some(ref s) = stream {
                    let (latest_seq, buffered_frames, reset_count) = s.ring.stats();
                    ResponseEnvelope::ok(
                        req.id,
                        json!({
                            "running": true,
                            "backend": backend_name(),
                            "displayIndex": s.display_index,
                            "latestSeq": latest_seq,
                            "bufferedFrames": buffered_frames,
                            "resetCount": reset_count,
                            "inBurst": now_ms() < s.burst_until_ms.load(Ordering::Relaxed)
                        }),
                    )
                } else {
                    ResponseEnvelope::ok(
                        req.id,
                        json!({
                            "running": false,
                            "backend": backend_name()
                        }),
                    )
                }
            }
            Command::StartStream {
                display_index,
                max_height,
                jpeg_quality,
                idle_fps,
                burst_fps,
                min_change_ratio,
            } => {
                if let Some(mut old) = stream.take() {
                    old.stop_and_join();
                }
                match start_capture_stream(
                    display_index,
                    max_height,
                    jpeg_quality,
                    idle_fps,
                    burst_fps,
                    min_change_ratio,
                ) {
                    Ok(handle) => {
                        stream = Some(handle);
                        ResponseEnvelope::ok(
                            req.id,
                            json!({
                                "started": true,
                                "displayIndex": display_index,
                                "backend": backend_name()
                            }),
                        )
                    }
                    Err(e) => ResponseEnvelope::err(req.id, e),
                }
            }
            Command::StopStream => {
                if let Some(mut old) = stream.take() {
                    old.stop_and_join();
                }
                ResponseEnvelope::ok(req.id, json!({ "stopped": true }))
            }
            Command::SetBurst { duration_ms } => {
                if let Some(ref s) = stream {
                    let until = now_ms().saturating_add(duration_ms.clamp(100, 15_000));
                    s.burst_until_ms.store(until, Ordering::Relaxed);
                    ResponseEnvelope::ok(req.id, json!({ "burstUntilMs": until }))
                } else {
                    ResponseEnvelope::err(req.id, "capture stream is not running")
                }
            }
            Command::GetLatest {
                since_seq,
                include_image,
            } => {
                if let Some(ref s) = stream {
                    let include = include_image.unwrap_or(true);
                    match s.ring.latest() {
                        Some(frame) => {
                            if let Some(since) = since_seq {
                                if frame.seq <= since {
                                    ResponseEnvelope::ok(
                                        req.id,
                                        json!({ "changed": false, "seq": frame.seq }),
                                    )
                                } else {
                                    ResponseEnvelope::ok(req.id, frame_to_json(&frame, include))
                                }
                            } else {
                                ResponseEnvelope::ok(req.id, frame_to_json(&frame, include))
                            }
                        }
                        None => ResponseEnvelope::ok(
                            req.id,
                            json!({ "changed": false, "seq": 0, "waiting": true }),
                        ),
                    }
                } else {
                    ResponseEnvelope::err(req.id, "capture stream is not running")
                }
            }
            Command::WaitForChange {
                since_seq,
                timeout_ms,
                min_change_ratio,
                include_image,
            } => {
                if let Some(ref s) = stream {
                    let timeout = Duration::from_millis(timeout_ms.clamp(50, 30_000));
                    let min_ratio = min_change_ratio.unwrap_or(0.0015).clamp(0.0, 1.0);
                    let include = include_image.unwrap_or(true);
                    match s.ring.wait_for_change(since_seq, timeout, min_ratio) {
                        Some(frame) => ResponseEnvelope::ok(req.id, frame_to_json(&frame, include)),
                        None => {
                            let (latest_seq, _, _) = s.ring.stats();
                            ResponseEnvelope::ok(
                                req.id,
                                json!({
                                    "changed": false,
                                    "timedOut": true,
                                    "seq": latest_seq
                                }),
                            )
                        }
                    }
                } else {
                    ResponseEnvelope::err(req.id, "capture stream is not running")
                }
            }
            Command::CropLatest { rect, jpeg_quality } => {
                if let Some(ref s) = stream {
                    match s.ring.latest_raw() {
                        Some(raw) => match crop_bgra_to_jpeg(
                            &raw.bgra,
                            raw.width,
                            raw.height,
                            rect,
                            jpeg_quality,
                        ) {
                            Ok((jpeg, w, h)) => ResponseEnvelope::ok(
                                req.id,
                                json!({
                                    "seq": raw.seq,
                                    "width": w,
                                    "height": h,
                                    "jpegBytes": jpeg.len(),
                                    "mimeType": "image/jpeg",
                                    "imageBase64": BASE64.encode(&jpeg)
                                }),
                            ),
                            Err(e) => ResponseEnvelope::err(req.id, e),
                        },
                        None => ResponseEnvelope::err(req.id, "no raw frame captured yet"),
                    }
                } else {
                    ResponseEnvelope::err(req.id, "capture stream is not running")
                }
            }
            Command::Shutdown => {
                should_exit = true;
                ResponseEnvelope::ok(req.id, json!({ "shutdown": true }))
            }
        };

        let _ = writeln!(out, "{}", serde_json::to_string(&resp).unwrap());
        let _ = out.flush();
        if should_exit {
            break;
        }
    }

    if let Some(mut s) = stream.take() {
        s.stop_and_join();
    }
}

fn main() {
    init_dpi_awareness();
    let arg = std::env::args().nth(1);
    match arg.as_deref() {
        Some("version") => {
            println!("{}", serde_json::to_string(&version_payload()).unwrap());
        }
        Some("list-monitors") => match list_monitors_string_err() {
            Ok(monitors) => {
                println!(
                    "{}",
                    serde_json::to_string(&json!({ "monitors": monitors })).unwrap()
                );
            }
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        },
        _ => run_daemon(),
    }
}
