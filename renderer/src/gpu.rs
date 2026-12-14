//! Where frames are drawn: Skia on Metal (Ganesh) on the Mac, or Skia's CPU rasteriser anywhere. Both draw the
//! same ops; they differ in how a decoded frame becomes a Skia image (planes kept on the GPU and converted in the
//! fragment shader, or converted to the surface's own pixel format here) and in how frames are rasterised (one
//! at a time on the GPU; on the CPU several at once, each on its own thread: Target).
use crate::decode::Meta;
use anyhow::{anyhow, Result};
use skia_safe::{surfaces, AlphaType, Canvas, ColorType, Image, ImageInfo, Surface};

pub enum Backend {
    #[cfg(target_os = "macos")]
    Metal(metal_backend::Gpu),
    Cpu,
}

impl Backend {
    /// `want`: "metal", "cpu", or "auto" (Metal when there is a device).
    pub fn new(want: &str) -> Result<Backend> {
        match want {
            "cpu" => Ok(Backend::Cpu),
            #[cfg(target_os = "macos")]
            "metal" => Ok(Backend::Metal(metal_backend::Gpu::new()?)),
            #[cfg(target_os = "macos")]
            "auto" => Ok(metal_backend::Gpu::new().map(Backend::Metal).unwrap_or(Backend::Cpu)),
            #[cfg(not(target_os = "macos"))]
            "auto" => Ok(Backend::Cpu),
            other => Err(anyhow!("no \"{other}\" backend in this build (metal on macOS, cpu everywhere)")),
        }
    }

    pub fn name(&self) -> String {
        match self {
            #[cfg(target_os = "macos")]
            Backend::Metal(g) => format!("metal ({})", g.device_name),
            Backend::Cpu => "cpu".into(),
        }
    }

    /// Pictures are textures (which is what a VideoToolbox frame can be wrapped as).
    pub fn on_gpu(&self) -> bool {
        !matches!(self, Backend::Cpu)
    }

    /// Decoder threads convert to RGBA for this backend. Neither does: the CPU backend takes the planes too and
    /// converts them itself (raster::picture), straight into the pixels Skia draws from.
    pub fn wants_rgba(&self) -> bool {
        false
    }

    /// What a frame's pixels are: BGRA (what the encoder is fed), premultiplied, no colour space.
    pub fn info(w: i32, h: i32) -> ImageInfo {
        ImageInfo::new((w, h), ColorType::BGRA8888, AlphaType::Premul, None)
    }

    /// An offscreen render target with no colour space: every value is the gamma-encoded number, as the draw list
    /// says and as Chrome composites.
    pub fn surface(&mut self, w: i32, h: i32) -> Result<Surface> {
        let info = Backend::info(w, h);
        match self {
            #[cfg(target_os = "macos")]
            Backend::Metal(g) => g.surface(&info),
            Backend::Cpu => surfaces::raster(&info, None, None).ok_or_else(|| anyhow!("no raster surface {w}x{h}")),
        }
    }

    /// A decoded frame as an image. `mips`: it will be drawn well under its size.
    pub fn picture(&mut self, m: &Meta, data: &[u8], mips: bool) -> Option<Image> {
        match self {
            #[cfg(target_os = "macos")]
            Backend::Metal(g) => g.picture(m, data, mips),
            Backend::Cpu => raster::picture(m, data, mips),
        }
    }

    /// A VideoToolbox frame as an image, with no copy: the buffer's planes as textures (vt/skia.rs).
    #[cfg(target_os = "macos")]
    pub fn picture_vt(&mut self, m: &Meta, frame: &crate::vt::Surface, mips: bool) -> Option<Image> {
        match self {
            Backend::Metal(g) => {
                let device = g.device();
                g.vt.image(&mut g.ctx, device, m, frame, mips)
            }
            Backend::Cpu => None,
        }
    }

    /// Send the frame's drawing to the GPU (nothing to do on the CPU).
    pub fn flush(&mut self) {
        #[cfg(target_os = "macos")]
        if let Backend::Metal(g) = self {
            let _ = g.ctx.flush_and_submit();
        }
    }
}

/// The finished frame as BGRA bytes.
pub fn readback(surface: &mut Surface, out: &mut [u8]) -> bool {
    let (w, h) = (surface.width(), surface.height());
    let info = ImageInfo::new((w, h), ColorType::BGRA8888, AlphaType::Premul, None);
    surface.read_pixels(&info, out, (w * 4) as usize, (0, 0))
}

/// Where frames are drawn, and how they come out. On Metal, and on the CPU with one thread, a frame is drawn on
/// the one surface and is finished when its ops are. On the CPU with more threads the ops are recorded, and the
/// recordings are rasterised whole, each on its own surface and thread (Skia's rasteriser uses one thread per
/// surface), several frames at a time: finished frames come out in the order they went in, a few frames late.
/// A recording played on its own surface gives the pixels the direct draw gives.
pub struct Target {
    info: ImageInfo,
    /// the surface frames are drawn on directly (none when they are recorded)
    surface: Option<Surface>,
    frames: Option<raster::Frames>,
}

impl Target {
    pub fn new(backend: &mut Backend, w: i32, h: i32) -> Result<Target> {
        let info = Backend::info(w, h);
        let threads = if matches!(backend, Backend::Cpu) { raster::threads() } else { 1 };
        if threads > 1 {
            return Ok(Target { info, surface: None, frames: Some(raster::Frames::new(threads)) });
        }
        Ok(Target { info, surface: Some(backend.surface(w, h)?), frames: None })
    }

    /// The canvas to draw the next frame on.
    pub fn canvas(&mut self) -> &Canvas {
        match (&mut self.frames, &mut self.surface) {
            (Some(f), _) => f.begin(&self.info),
            (None, Some(s)) => s.canvas(),
            (None, None) => unreachable!("a target has a surface or records"),
        }
    }

    /// The frame's ops are all drawn (and flushed). `out` is called for every frame that is finished by now, in
    /// order, with its number and the surface holding it: this frame, or with recorded frames, earlier ones.
    pub fn finish(&mut self, frame: u32, out: &mut dyn FnMut(u32, &mut Surface) -> Result<()>) -> Result<()> {
        match (&mut self.frames, &mut self.surface) {
            (Some(f), _) => f.submit(frame, &self.info, out),
            (None, Some(s)) => out(frame, s),
            (None, None) => unreachable!("a target has a surface or records"),
        }
    }

    /// After the last frame: wait for the frames still being rasterised.
    pub fn drain(&mut self, out: &mut dyn FnMut(u32, &mut Surface) -> Result<()>) -> Result<()> {
        match &mut self.frames {
            Some(f) => f.drain(out),
            None => Ok(()),
        }
    }
}

/// The CPU backend's own work, on every core: decoded planes to pixels, and recorded frames to surfaces.
pub mod raster {
    use crate::decode::Meta;
    use anyhow::{anyhow, Result};
    use skia_safe::{
        surfaces, AlphaType, Bitmap, Canvas, ColorType, Image, ImageInfo, Picture, PictureRecorder, Rect, Surface,
    };
    use std::collections::BTreeMap;
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;

    /// Rows a thread is worth starting for.
    const MIN_ROWS: usize = 64;

    /// Threads for converting pictures and for rasterising frames: every core up to 16, or STUDIO_RENDER_THREADS
    /// (1: frames are drawn one at a time on the calling thread).
    pub fn threads() -> usize {
        std::env::var("STUDIO_RENDER_THREADS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or_else(|| std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).min(16))
            .clamp(1, 64)
    }

    /// `f(first row, rows)` over the rows of `px` (`row_bytes` each), split between threads.
    fn in_bands(px: &mut [u8], row_bytes: usize, threads: usize, f: impl Fn(usize, &mut [u8]) + Sync) {
        let rows_total = px.len() / row_bytes;
        let n = threads.min(rows_total / MIN_ROWS).max(1);
        let per = rows_total.div_ceil(n);
        if n == 1 {
            return f(0, px);
        }
        std::thread::scope(|s| {
            for (i, band) in px.chunks_mut(per * row_bytes).enumerate() {
                let f = &f;
                s.spawn(move || f(i * per, band));
            }
        });
    }

    /// A raster surface on its way to or from the thread that draws on it. Nothing else holds it meanwhile.
    struct Owned(Surface);
    // SAFETY: a raster surface is its pixels and a canvas, with no ties to the thread that made it; an Owned is
    // the only handle to its surface, and is moved, never shared
    unsafe impl Send for Owned {}

    struct Job {
        seq: u64,
        frame: u32,
        picture: Picture,
        surface: Owned,
    }

    /// Recorded frames, rasterised by a pool of threads, handed back in order.
    pub struct Frames {
        recorder: PictureRecorder,
        jobs: Option<Sender<Job>>,
        done: Receiver<(u64, u32, Owned)>,
        workers: Vec<JoinHandle<()>>,
        /// finished frames waiting for an earlier one, by sequence number
        ready: BTreeMap<u64, (u32, Owned)>,
        spare: Vec<Owned>,
        submitted: u64,
        delivered: u64,
    }

    impl Frames {
        pub fn new(threads: usize) -> Frames {
            let (jobs, rx) = channel::<Job>();
            let (tx, done) = channel();
            let rx = Arc::new(Mutex::new(rx));
            let workers = (0..threads)
                .map(|_| {
                    let (rx, tx) = (rx.clone(), tx.clone());
                    std::thread::spawn(move || loop {
                        let job = rx.lock().map(|q| q.recv());
                        let Ok(Ok(Job { seq, frame, picture, mut surface })) = job else { break };
                        surface.0.canvas().draw_picture(&picture, None, None);
                        drop(picture); // the frame's decoded pictures go with it
                        if tx.send((seq, frame, surface)).is_err() {
                            break;
                        }
                    })
                })
                .collect();
            Frames {
                recorder: PictureRecorder::new(),
                jobs: Some(jobs),
                done,
                workers,
                ready: BTreeMap::new(),
                spare: vec![],
                submitted: 0,
                delivered: 0,
            }
        }

        pub fn begin(&mut self, info: &ImageInfo) -> &Canvas {
            // no bounding-box hierarchy: every op is played on the whole frame
            self.recorder.begin_recording(Rect::from_wh(info.width() as f32, info.height() as f32), false)
        }

        /// Queue the frame just recorded, and hand out what is finished. Waits when as many frames are in the
        /// works as there are threads: that is what holds memory (each waiting frame keeps its decoded pictures).
        pub fn submit(
            &mut self,
            frame: u32,
            info: &ImageInfo,
            out: &mut dyn FnMut(u32, &mut Surface) -> Result<()>,
        ) -> Result<()> {
            let picture = self
                .recorder
                .finish_recording_as_picture(None)
                .ok_or_else(|| anyhow!("frame {frame}: nothing was recorded"))?;
            let surface = match self.spare.pop() {
                Some(s) => s,
                None => Owned(
                    surfaces::raster(info, None, None)
                        .ok_or_else(|| anyhow!("no raster surface {}x{}", info.width(), info.height()))?,
                ),
            };
            let job = Job { seq: self.submitted, frame, picture, surface };
            self.jobs.as_ref().and_then(|j| j.send(job).ok()).ok_or_else(|| anyhow!("the raster threads are gone"))?;
            self.submitted += 1;
            self.collect(self.workers.len() as u64, out)
        }

        pub fn drain(&mut self, out: &mut dyn FnMut(u32, &mut Surface) -> Result<()>) -> Result<()> {
            self.collect(1, out)
        }

        /// Hand out finished frames in order, waiting while `limit` or more are still in the works.
        fn collect(&mut self, limit: u64, out: &mut dyn FnMut(u32, &mut Surface) -> Result<()>) -> Result<()> {
            loop {
                while let Ok((seq, frame, s)) = self.done.try_recv() {
                    self.ready.insert(seq, (frame, s));
                }
                while let Some((frame, mut s)) = self.ready.remove(&self.delivered) {
                    self.delivered += 1;
                    out(frame, &mut s.0)?;
                    self.spare.push(s);
                }
                if self.submitted - self.delivered < limit {
                    return Ok(());
                }
                let (seq, frame, s) = self.done.recv().map_err(|_| anyhow!("a raster thread died"))?;
                self.ready.insert(seq, (frame, s));
            }
        }
    }

    impl Drop for Frames {
        fn drop(&mut self) {
            self.jobs = None; // the threads' queue closes
            for w in self.workers.drain(..) {
                let _ = w.join();
            }
        }
    }

    /// Planes (Y, U, V[, A], 8-bit, tightly packed) to an image in the surface's pixel format (BGRA, premultiplied),
    /// by the file's own matrix and range. The pixels are written once, into the memory the image keeps.
    pub fn picture(m: &Meta, planes: &[u8], mips: bool) -> Option<Image> {
        let (w, h) = (m.width as usize, m.height as usize);
        if w == 0 || h == 0 || planes.len() < m.plane_bytes() {
            return None;
        }
        let at = if m.alpha { AlphaType::Premul } else { AlphaType::Opaque };
        let info = ImageInfo::new((m.width, m.height), ColorType::BGRA8888, at, None);
        let mut bm = Bitmap::new();
        if !bm.try_alloc_pixels_info(&info, w * 4) {
            return None;
        }
        // SAFETY: the bitmap was just allocated with w × 4 bytes a row and h rows, and is not shared yet
        let px = unsafe { std::slice::from_raw_parts_mut(bm.pixels() as *mut u8, w * h * 4) };
        let conv = Convert::new(m);
        in_bands(px, w * 4, threads(), |first, band| conv.rows(planes, first, band));
        bm.set_immutable(); // the image shares the pixels instead of copying them
        let img = bm.as_image();
        if mips {
            img.with_default_mipmaps().or(Some(img))
        } else {
            Some(img)
        }
    }

    /// YUV to RGB as the Metal backend's shader does it, so the two backends draw one picture: chroma is
    /// interpolated between its samples (bilinear, sited mid-way between the luma samples it covers) and the result
    /// is rounded. In 13-bit fixed point; chroma arrives in sixteenths (the upsample's weights sum to 16) and is
    /// shifted back after its coefficient.
    struct Convert {
        w: usize,
        h: usize,
        cw: usize,
        ch: usize,
        alpha: bool,
        y_off: i32,
        y_k: i32,
        rv: i32,
        gu: i32,
        gv: i32,
        bu: i32,
        /// half a level, added before the shift: the result is rounded, as the shader's is
        bias: i32,
    }

    const Q: i32 = 13;

    impl Convert {
        fn new(m: &Meta) -> Convert {
            let (kr, kb) = if m.bt601 { (0.299f64, 0.114f64) } else { (0.2126, 0.0722) };
            let kg = 1.0 - kr - kb;
            let (y_off, y_scale, c_scale) =
                if m.full_range { (0, 1.0, 1.0) } else { (16, 255.0 / 219.0, 255.0 / 224.0) };
            let (rv, bu) = (2.0 * (1.0 - kr) * c_scale, 2.0 * (1.0 - kb) * c_scale);
            let (gu, gv) = (-bu * kb / kg, -rv * kr / kg);
            let q = |v: f64| (v * (1 << Q) as f64).round() as i32;
            Convert {
                w: m.width as usize,
                h: m.height as usize,
                cw: (m.width as usize + 1) / 2,
                ch: (m.height as usize + 1) / 2,
                alpha: m.alpha,
                y_off,
                y_k: q(y_scale),
                rv: q(rv),
                gu: q(gu),
                gv: q(gv),
                bu: q(bu),
                bias: 1 << (Q - 1),
            }
        }

        /// One chroma plane's row for luma row `row`, at luma width, in sixteenths, less the 128 offset.
        fn chroma_row(&self, plane: &[u8], row: usize, out: &mut [i32]) {
            let (cw, ch) = (self.cw, self.ch);
            let near = &plane[(row / 2) * cw..][..cw];
            // Chroma sits between the two luma rows (and columns) it covers: a luma sample is a quarter of the way
            // from its own chroma sample to the next one on its side. Edges repeat.
            let other = if row % 2 == 1 { (row / 2 + 1).min(ch - 1) } else { (row / 2).saturating_sub(1) };
            let far = &plane[other * cw..][..cw];
            let v = |i: usize| 3 * near[i] as i32 + far[i] as i32;
            for (x, o) in out.iter_mut().enumerate() {
                let i = x / 2;
                let j = if x % 2 == 1 { (i + 1).min(cw - 1) } else { i.saturating_sub(1) };
                *o = 3 * v(i) + v(j) - 128 * 16;
            }
        }

        /// Rows `first..` of the picture into `out` (whole rows of BGRA).
        fn rows(&self, planes: &[u8], first: usize, out: &mut [u8]) {
            let (w, h) = (self.w, self.h);
            let (y_pl, rest) = planes.split_at(w * h);
            let (u_pl, rest) = rest.split_at(self.cw * self.ch);
            let (v_pl, a_pl) = rest.split_at(self.cw * self.ch);
            let (mut u, mut v) = (vec![0i32; w], vec![0i32; w]);
            let px = |v: i32| (v >> Q).clamp(0, 255);
            for (k, o) in out.chunks_exact_mut(w * 4).enumerate() {
                let row = first + k;
                self.chroma_row(u_pl, row, &mut u);
                self.chroma_row(v_pl, row, &mut v);
                let y_row = &y_pl[row * w..][..w];
                for x in 0..w {
                    let y = (y_row[x] as i32 - self.y_off) * self.y_k + self.bias;
                    let (cu, cv) = (u[x], v[x]);
                    let o = &mut o[x * 4..x * 4 + 4];
                    o[0] = px(y + ((self.bu * cu) >> 4)) as u8;
                    o[1] = px(y + ((self.gu * cu + self.gv * cv) >> 4)) as u8;
                    o[2] = px(y + ((self.rv * cv) >> 4)) as u8;
                    o[3] = 255;
                }
                if self.alpha {
                    let a_row = &a_pl[row * w..][..w];
                    for x in 0..w {
                        let a = a_row[x] as u32;
                        let o = &mut o[x * 4..x * 4 + 4];
                        for c in &mut o[..3] {
                            let p = *c as u32 * a + 128;
                            *c = ((p + (p >> 8)) >> 8) as u8;
                        }
                        o[3] = a as u8;
                    }
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        fn meta(w: i32, h: i32, alpha: bool, full_range: bool, bt601: bool) -> Meta {
            Meta {
                path: String::new(),
                width: w,
                height: h,
                alpha,
                full_range,
                bt601,
                ten_bit: false,
                out_pix_fmt: "yuv420p",
                codec: "h264".into(),
                pix_fmt: "yuv420p".into(),
            }
        }
        fn convert(m: &Meta, planes: &[u8]) -> Vec<u8> {
            let mut out = vec![0u8; (m.width * m.height * 4) as usize];
            Convert::new(m).rows(planes, 0, &mut out);
            out
        }
        #[test]
        fn full_range_bt601_grey_and_red() {
            let m = meta(2, 2, false, true, true);
            // Y=76 U=85 V=255 is pure red in JPEG's matrix; the bytes are B, G, R, A
            let red = convert(&m, &[76, 76, 76, 76, 85, 255]);
            assert!(red[2] >= 253 && red[1] <= 1 && red[0] <= 1 && red[3] == 255, "{:?}", &red[..4]);
            assert_eq!(&convert(&m, &[128, 128, 128, 128, 128, 128])[..4], &[128, 128, 128, 255]);
        }
        #[test]
        fn limited_range_reaches_black_and_white() {
            let m = meta(2, 2, false, false, false);
            assert_eq!(&convert(&m, &[16, 16, 16, 16, 128, 128])[..4], &[0, 0, 0, 255]);
            assert_eq!(&convert(&m, &[235, 235, 235, 235, 128, 128])[..4], &[255, 255, 255, 255]);
        }
        #[test]
        fn alpha_premultiplies() {
            let m = meta(2, 2, true, true, true);
            let half = convert(&m, &[200, 200, 200, 200, 128, 128, 128, 128, 128, 128]);
            assert_eq!(&half[..4], &[100, 100, 100, 128]);
        }
        #[test]
        fn bands_match_one_pass() {
            let m = meta(64, 256, false, false, false);
            let planes: Vec<u8> = (0..m.plane_bytes()).map(|i| (i * 7 % 251) as u8).collect();
            let whole = convert(&m, &planes);
            let mut banded = vec![0u8; whole.len()];
            let conv = Convert::new(&m);
            in_bands(&mut banded, 64 * 4, 4, |first, band| conv.rows(&planes, first, band));
            assert_eq!(whole, banded);
        }
    }
}

#[cfg(target_os = "macos")]
pub mod metal_backend {
    use crate::decode::Meta;
    use anyhow::{anyhow, Result};
    use foreign_types_shared::ForeignType;
    use skia_safe::gpu::{self, mtl, DirectContext};
    use skia_safe::{
        yuva_info::PlaneConfig, yuva_info::Subsampling, yuva_pixmap_info::DataType, Data, Image, ImageInfo, Surface,
        YUVAInfo, YUVAPixmapInfo, YUVAPixmaps, YUVColorSpace,
    };

    /// The GPU texture cache's budget, MB: 1024, or STUDIO_RENDER_GPU_CACHE_MB.
    fn gpu_cache_mb() -> usize {
        std::env::var("STUDIO_RENDER_GPU_CACHE_MB").ok().and_then(|v| v.parse().ok()).unwrap_or(1024).max(64)
    }

    pub struct Gpu {
        pub ctx: DirectContext,
        pub device_name: String,
        /// VideoToolbox frames to Skia images (Backend::picture_vt)
        pub vt: crate::vt::skia::Bridge,
        _device: metal::Device,
        _queue: metal::CommandQueue,
    }

    impl Gpu {
        /// The discrete GPU when there is one (the Radeon in an Intel MacBook Pro), unless STUDIO_RENDER_GPU=low.
        pub fn new() -> Result<Self> {
            let want_low = std::env::var("STUDIO_RENDER_GPU").map(|v| v == "low").unwrap_or(false);
            let all = metal::Device::all();
            let device = all
                .iter()
                .find(|d| d.is_low_power() == want_low && !d.is_removable())
                .cloned()
                .or_else(metal::Device::system_default)
                .ok_or_else(|| anyhow!("no Metal device"))?;
            let queue = device.new_command_queue();
            let backend =
                unsafe { mtl::BackendContext::new(device.as_ptr() as mtl::Handle, queue.as_ptr() as mtl::Handle) };
            // mip levels are picked half a level sharp (the larger level, as the browser decodes an image at the
            // first size at or above the one it is drawn at)
            let mut opts = gpu::ContextOptions::default();
            opts.sharpen_mipmapped_textures = true;
            let mut ctx = gpu::direct_contexts::make_metal(&backend, &opts)
                .ok_or_else(|| anyhow!("Skia could not make a Metal context"))?;
            // Skia's default 256 MB texture budget is less than a frame can use (four 4920×3280 stills are 258 MB
            // before their mips, beside a 4K video frame): over budget, the stills' textures are purged at every
            // flush and their PNGs decoded again in the next frame's draw, which was most of the render's time
            ctx.set_resource_cache_limit(gpu_cache_mb() << 20);
            Ok(Gpu {
                ctx,
                device_name: device.name().to_string(),
                vt: Default::default(),
                _device: device,
                _queue: queue,
            })
        }

        /// The MTLDevice, for the texture cache VideoToolbox frames are wrapped through.
        pub fn device(&self) -> *mut std::ffi::c_void {
            self._device.as_ptr() as *mut _
        }

        /// The queue Skia draws on: the preview presents its window's drawable on it, after the frame's drawing.
        pub fn queue(&self) -> &metal::CommandQueue {
            &self._queue
        }
        pub fn metal_device(&self) -> &metal::Device {
            &self._device
        }

        pub fn surface(&mut self, info: &ImageInfo) -> Result<Surface> {
            gpu::surfaces::render_target(
                &mut self.ctx,
                gpu::Budgeted::Yes,
                info,
                None,
                gpu::SurfaceOrigin::TopLeft,
                None,
                false,
                None,
            )
            .ok_or_else(|| anyhow!("no GPU surface {}x{}", info.width(), info.height()))
        }

        /// Planes (Y, U, V[, A], 8-bit, tightly packed) to a GPU image that stays planar: Skia converts to RGB in the
        /// fragment shader when it is drawn, by the file's own matrix and range.
        pub fn picture(&mut self, m: &Meta, data: &[u8], mips: bool) -> Option<Image> {
            let space = match (m.bt601, m.full_range) {
                (true, true) => YUVColorSpace::JPEG_Full,
                (true, false) => YUVColorSpace::Rec601_Limited,
                (false, true) => YUVColorSpace::Rec709_Full,
                (false, false) => YUVColorSpace::Rec709_Limited,
            };
            let info = YUVAInfo::new(
                (m.width, m.height),
                if m.alpha { PlaneConfig::Y_U_V_A } else { PlaneConfig::Y_U_V },
                Subsampling::S420,
                space,
                None,
                None,
            )?;
            let pinfo = YUVAPixmapInfo::from_data_type(&info, DataType::Unorm8, None)?;
            let pix = YUVAPixmaps::from_data(&pinfo, Data::new_copy(data))?;
            let m = if mips { gpu::Mipmapped::Yes } else { gpu::Mipmapped::No };
            gpu::images::texture_from_yuva_pixmaps(&mut self.ctx, &pix, m, false, None)
        }
    }
}
