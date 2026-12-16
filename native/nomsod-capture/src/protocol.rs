use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedRect {
    pub x: u16,
    pub y: u16,
    pub w: u16,
    pub h: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub index: usize,
    pub device_name: String,
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestEnvelope {
    pub id: u64,
    #[serde(flatten)]
    pub command: Command,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum Command {
    Version,
    ListMonitors,
    Status,
    StartStream {
        #[serde(default, rename = "displayIndex")]
        display_index: usize,
        #[serde(default = "default_max_height", rename = "maxHeight")]
        max_height: u32,
        #[serde(default = "default_jpeg_quality", rename = "jpegQuality")]
        jpeg_quality: u8,
        #[serde(default = "default_idle_fps", rename = "idleFps")]
        idle_fps: f32,
        #[serde(default = "default_burst_fps", rename = "burstFps")]
        burst_fps: f32,
        #[serde(default = "default_min_change_ratio", rename = "minChangeRatio")]
        min_change_ratio: f32,
    },
    StopStream,
    SetBurst {
        #[serde(default = "default_burst_duration_ms", rename = "durationMs")]
        duration_ms: u64,
    },
    GetLatest {
        #[serde(default, rename = "sinceSeq")]
        since_seq: Option<u64>,
        #[serde(default, rename = "includeImage")]
        include_image: Option<bool>,
    },
    WaitForChange {
        #[serde(rename = "sinceSeq")]
        since_seq: u64,
        #[serde(default = "default_wait_timeout_ms", rename = "timeoutMs")]
        timeout_ms: u64,
        #[serde(default, rename = "minChangeRatio")]
        min_change_ratio: Option<f32>,
        #[serde(default, rename = "includeImage")]
        include_image: Option<bool>,
    },
    CropLatest {
        rect: NormalizedRect,
        #[serde(default = "default_jpeg_quality", rename = "jpegQuality")]
        jpeg_quality: u8,
    },
    Shutdown,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseEnvelope {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ResponseEnvelope {
    pub fn ok(id: u64, result: serde_json::Value) -> Self {
        Self {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: u64, message: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(message.into()),
        }
    }
}

fn default_max_height() -> u32 {
    900
}

fn default_jpeg_quality() -> u8 {
    78
}

fn default_idle_fps() -> f32 {
    2.0
}

fn default_burst_fps() -> f32 {
    8.0
}

fn default_min_change_ratio() -> f32 {
    0.0015
}

fn default_burst_duration_ms() -> u64 {
    1500
}

fn default_wait_timeout_ms() -> u64 {
    2000
}
