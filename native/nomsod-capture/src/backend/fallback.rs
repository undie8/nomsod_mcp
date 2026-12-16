use crate::backend::CaptureEvent;
use crate::protocol::MonitorInfo;

pub fn init_dpi_awareness() {}

pub fn list_monitors() -> Result<Vec<MonitorInfo>, String> {
    Err("native capture backend is not yet implemented for this OS".to_string())
}

pub struct FallbackCapturer;

impl FallbackCapturer {
    pub fn new(_display_index: usize) -> Result<Self, String> {
        Err("native capture backend is not yet implemented for this OS".to_string())
    }

    pub fn poll_frame(&mut self, _timeout_ms: u32) -> Result<CaptureEvent<'_>, String> {
        Err("native capture backend is not yet implemented for this OS".to_string())
    }
}
