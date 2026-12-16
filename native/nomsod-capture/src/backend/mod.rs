use crate::protocol::{MonitorInfo, NormalizedRect};

pub enum CaptureEvent<'a> {
    Unchanged,
    Frame {
        width: u32,
        height: u32,
        bgra: &'a [u8],
        dirty_box: Option<NormalizedRect>,
        dirty_rect_count: usize,
    },
    #[allow(dead_code)]
    SessionReset,
}

#[cfg(windows)]
pub mod windows_dxgi;
#[cfg(windows)]
pub use windows_dxgi::{init_dpi_awareness, list_monitors, DxgiCapturer as PlatformCapturer};

#[cfg(target_os = "macos")]
pub mod macos_sck;
#[cfg(target_os = "macos")]
pub use macos_sck::{init_dpi_awareness, list_monitors, SckCapturer as PlatformCapturer};

#[cfg(all(not(windows), not(target_os = "macos")))]
pub mod fallback;
#[cfg(all(not(windows), not(target_os = "macos")))]
pub use fallback::{init_dpi_awareness, list_monitors, FallbackCapturer as PlatformCapturer};

pub fn backend_name() -> &'static str {
    #[cfg(windows)]
    {
        "windows-dxgi"
    }
    #[cfg(target_os = "macos")]
    {
        "macos-screencapturekit"
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        "unsupported"
    }
}

pub fn list_monitors_string_err() -> Result<Vec<MonitorInfo>, String> {
    list_monitors().map_err(|e| e.to_string())
}
