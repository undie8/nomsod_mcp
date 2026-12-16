use std::slice;
use std::time::{Duration, Instant};

use windows::core::{Error, Interface, Result};
use windows::Win32::Foundation::{E_ACCESSDENIED, RECT};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput, IDXGIOutput1,
    IDXGIOutputDuplication, IDXGIResource, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_INVALID_CALL,
    DXGI_ERROR_NOT_FOUND, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

use crate::backend::CaptureEvent;
use crate::protocol::{MonitorInfo, NormalizedRect};

pub fn init_dpi_awareness() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

pub fn list_monitors() -> Result<Vec<MonitorInfo>> {
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
        let mut monitors = Vec::new();
        let mut adapter_idx = 0u32;

        loop {
            let adapter = match factory.EnumAdapters1(adapter_idx) {
                Ok(a) => a,
                Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(e) => return Err(e),
            };
            adapter_idx += 1;

            let mut output_idx = 0u32;
            loop {
                let output = match adapter.EnumOutputs(output_idx) {
                    Ok(o) => o,
                    Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                    Err(e) => return Err(e),
                };
                output_idx += 1;

                let desc = output.GetDesc()?;
                if !desc.AttachedToDesktop.as_bool() {
                    continue;
                }
                let r = desc.DesktopCoordinates;
                let width = (r.right - r.left).max(0) as u32;
                let height = (r.bottom - r.top).max(0) as u32;
                if width == 0 || height == 0 {
                    continue;
                }

                let name_len = desc
                    .DeviceName
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(desc.DeviceName.len());
                let device_name = String::from_utf16_lossy(&desc.DeviceName[..name_len]);

                monitors.push(MonitorInfo {
                    index: monitors.len(),
                    device_name,
                    left: r.left,
                    top: r.top,
                    width,
                    height,
                    is_primary: r.left == 0 && r.top == 0,
                });
            }
        }
        Ok(monitors)
    }
}

struct FrameReleaseGuard {
    dupl: IDXGIOutputDuplication,
}

impl Drop for FrameReleaseGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = self.dupl.ReleaseFrame();
        }
    }
}

struct ActiveSession {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    dupl: IDXGIOutputDuplication,
    staging: Option<ID3D11Texture2D>,
    width: u32,
    height: u32,
}

pub struct DxgiCapturer {
    display_index: usize,
    session: Option<ActiveSession>,
    bgra_buf: Vec<u8>,
    dirty_buf: Vec<RECT>,
    last_recover_attempt: Option<Instant>,
    recover_backoff: Duration,
}

impl DxgiCapturer {
    pub fn new(display_index: usize) -> Result<Self> {
        let mut capturer = Self {
            display_index,
            session: None,
            bgra_buf: Vec::new(),
            dirty_buf: Vec::with_capacity(64),
            last_recover_attempt: None,
            recover_backoff: Duration::from_millis(150),
        };
        capturer.recreate_session()?;
        Ok(capturer)
    }

    pub fn poll_frame(&mut self, timeout_ms: u32) -> Result<CaptureEvent<'_>> {
        if self.session.is_none() {
            let ready = self
                .last_recover_attempt
                .map(|t| t.elapsed() >= self.recover_backoff)
                .unwrap_or(true);
            if !ready {
                std::thread::sleep(Duration::from_millis(50));
                return Ok(CaptureEvent::Unchanged);
            }
            self.last_recover_attempt = Some(Instant::now());
            match self.recreate_session() {
                Ok(()) => {
                    self.recover_backoff = Duration::from_millis(150);
                    return Ok(CaptureEvent::SessionReset);
                }
                Err(e) if is_recoverable_error(&e) => {
                    self.recover_backoff = (self.recover_backoff * 2).min(Duration::from_secs(2));
                    return Ok(CaptureEvent::Unchanged);
                }
                Err(e) => return Err(e),
            }
        }

        let session = self.session.as_mut().unwrap();
        let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;

        let acquire_res = unsafe {
            session
                .dupl
                .AcquireNextFrame(timeout_ms, &mut frame_info, &mut resource)
        };

        if let Err(err) = acquire_res {
            if err.code() == DXGI_ERROR_WAIT_TIMEOUT {
                return Ok(CaptureEvent::Unchanged);
            }
            if is_recoverable_error(&err) {
                self.session = None;
                self.last_recover_attempt = Some(Instant::now());
                return Ok(CaptureEvent::Unchanged);
            }
            return Err(err);
        }

        let _guard = FrameReleaseGuard {
            dupl: session.dupl.clone(),
        };

        if frame_info.AccumulatedFrames == 0 && frame_info.TotalMetadataBufferSize == 0 {
            return Ok(CaptureEvent::Unchanged);
        }

        let dirty_count = read_dirty_rects(
            &session.dupl,
            frame_info.TotalMetadataBufferSize,
            &mut self.dirty_buf,
        )?;
        let dirty_box = compute_normalized_union(
            &self.dirty_buf[..dirty_count],
            session.width,
            session.height,
        );

        let gpu_tex: ID3D11Texture2D = resource
            .ok_or_else(|| Error::from(DXGI_ERROR_INVALID_CALL))?
            .cast()?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { gpu_tex.GetDesc(&mut desc) };

        ensure_staging_texture(session, &desc)?;
        let staging = session.staging.as_ref().unwrap();

        unsafe {
            session.context.CopyResource(staging, &gpu_tex);
        }

        copy_staging_to_bgra(
            &session.context,
            staging,
            desc.Width,
            desc.Height,
            &mut self.bgra_buf,
        )?;

        Ok(CaptureEvent::Frame {
            width: desc.Width,
            height: desc.Height,
            bgra: &self.bgra_buf,
            dirty_box,
            dirty_rect_count: dirty_count,
        })
    }

    fn recreate_session(&mut self) -> Result<()> {
        unsafe {
            let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
            let (adapter, output, width, height) =
                find_output_by_index(&factory, self.display_index)?;

            let feature_levels = [D3D_FEATURE_LEVEL_11_0];
            let mut device = None;
            let mut context = None;

            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                None,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                Some(&feature_levels),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;

            let device = device.unwrap();
            let context = context.unwrap();
            let output1: IDXGIOutput1 = output.cast()?;
            let dupl = output1.DuplicateOutput(&device)?;

            self.session = Some(ActiveSession {
                device,
                context,
                dupl,
                staging: None,
                width,
                height,
            });
            Ok(())
        }
    }
}

fn is_recoverable_error(err: &Error) -> bool {
    matches!(
        err.code(),
        DXGI_ERROR_ACCESS_LOST | DXGI_ERROR_INVALID_CALL | E_ACCESSDENIED
    )
}

unsafe fn find_output_by_index(
    factory: &IDXGIFactory1,
    target_index: usize,
) -> Result<(IDXGIAdapter1, IDXGIOutput, u32, u32)> {
    let mut seen = 0usize;
    let mut adapter_idx = 0u32;

    loop {
        let adapter = factory.EnumAdapters1(adapter_idx)?;
        adapter_idx += 1;

        let mut output_idx = 0u32;
        loop {
            let output = match adapter.EnumOutputs(output_idx) {
                Ok(o) => o,
                Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(e) => return Err(e),
            };
            output_idx += 1;

            let desc = output.GetDesc()?;
            if !desc.AttachedToDesktop.as_bool() {
                continue;
            }
            let r = desc.DesktopCoordinates;
            let w = (r.right - r.left).max(0) as u32;
            let h = (r.bottom - r.top).max(0) as u32;
            if w == 0 || h == 0 {
                continue;
            }

            if seen == target_index {
                return Ok((adapter, output, w, h));
            }
            seen += 1;
        }
    }
}

fn read_dirty_rects(
    dupl: &IDXGIOutputDuplication,
    metadata_bytes: u32,
    buf: &mut Vec<RECT>,
) -> Result<usize> {
    if metadata_bytes == 0 {
        return Ok(0);
    }
    let rect_size = std::mem::size_of::<RECT>();
    let needed = (metadata_bytes as usize / rect_size).max(1);
    if buf.len() < needed {
        buf.resize(needed, RECT::default());
    }
    let mut required_bytes = 0u32;
    let byte_len = (buf.len() * rect_size) as u32;

    unsafe {
        dupl.GetFrameDirtyRects(byte_len, buf.as_mut_ptr(), &mut required_bytes)?;
    }
    Ok((required_bytes as usize) / rect_size)
}

fn compute_normalized_union(rects: &[RECT], width: u32, height: u32) -> Option<NormalizedRect> {
    if rects.is_empty() || width == 0 || height == 0 {
        return None;
    }
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;

    for r in rects {
        min_x = min_x.min(r.left.max(0));
        min_y = min_y.min(r.top.max(0));
        max_x = max_x.max(r.right.min(width as i32));
        max_y = max_y.max(r.bottom.min(height as i32));
    }
    if max_x <= min_x || max_y <= min_y {
        return None;
    }

    let x = ((min_x as u64 * 1000) / width as u64).min(1000) as u16;
    let y = ((min_y as u64 * 1000) / height as u64).min(1000) as u16;
    let w = (((max_x - min_x) as u64 * 1000) / width as u64).clamp(1, 1000 - x as u64) as u16;
    let h = (((max_y - min_y) as u64 * 1000) / height as u64).clamp(1, 1000 - y as u64) as u16;
    Some(NormalizedRect { x, y, w, h })
}

fn ensure_staging_texture(
    session: &mut ActiveSession,
    gpu_desc: &D3D11_TEXTURE2D_DESC,
) -> Result<()> {
    let needs_create = match &session.staging {
        None => true,
        Some(_) => session.width != gpu_desc.Width || session.height != gpu_desc.Height,
    };
    if !needs_create {
        return Ok(());
    }

    let staging_desc = D3D11_TEXTURE2D_DESC {
        Width: gpu_desc.Width,
        Height: gpu_desc.Height,
        MipLevels: 1,
        ArraySize: 1,
        Format: gpu_desc.Format,
        SampleDesc: gpu_desc.SampleDesc,
        Usage: D3D11_USAGE_STAGING,
        BindFlags: 0,
        CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
        MiscFlags: 0,
    };

    let mut tex = None;
    unsafe {
        session
            .device
            .CreateTexture2D(&staging_desc, None, Some(&mut tex))?;
    }
    session.staging = tex;
    session.width = gpu_desc.Width;
    session.height = gpu_desc.Height;
    Ok(())
}

fn copy_staging_to_bgra(
    context: &ID3D11DeviceContext,
    staging: &ID3D11Texture2D,
    width: u32,
    height: u32,
    dst: &mut Vec<u8>,
) -> Result<()> {
    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
    unsafe {
        context.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
    }

    let row_bytes = (width as usize) * 4;
    let total_bytes = row_bytes * (height as usize);
    dst.resize(total_bytes, 0);

    let pitch = mapped.RowPitch as usize;
    let src_ptr = mapped.pData as *const u8;

    unsafe {
        if pitch == row_bytes {
            let src = slice::from_raw_parts(src_ptr, total_bytes);
            dst.copy_from_slice(src);
        } else {
            for y in 0..(height as usize) {
                let src_row = slice::from_raw_parts(src_ptr.add(y * pitch), row_bytes);
                let dst_off = y * row_bytes;
                dst[dst_off..dst_off + row_bytes].copy_from_slice(src_row);
            }
        }
        context.Unmap(staging, 0);
    }
    Ok(())
}
