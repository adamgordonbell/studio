//! Where frames are drawn: Skia on Metal (Ganesh) on the Mac, or Skia's CPU rasteriser anywhere. Both draw the
//! same ops; they differ in how a decoded frame becomes a Skia image (planes kept on the GPU and converted in the
//! fragment shader, or RGBA converted on the decoder thread).
use crate::decode::Meta;
use anyhow::{anyhow, Result};
use skia_safe::{images, surfaces, AlphaType, ColorType, Data, Image, ImageInfo, Surface};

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

    /// Decoder threads convert to RGBA for this backend.
    pub fn wants_rgba(&self) -> bool {
        matches!(self, Backend::Cpu)
    }

    /// An offscreen render target with no colour space: every value is the gamma-encoded number, as the draw list
    /// says and as Chrome composites.
    pub fn surface(&mut self, w: i32, h: i32) -> Result<Surface> {
        let info = ImageInfo::new((w, h), ColorType::BGRA8888, AlphaType::Premul, None);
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
            Backend::Cpu => {
                let at = if m.alpha { AlphaType::Unpremul } else { AlphaType::Opaque };
                let info = ImageInfo::new((m.width, m.height), ColorType::RGBA8888, at, None);
                let img = images::raster_from_data(&info, Data::new_copy(data), m.width as usize * 4)?;
                if mips {
                    img.with_default_mipmaps().or(Some(img))
                } else {
                    Some(img)
                }
            }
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
            let ctx = gpu::direct_contexts::make_metal(&backend, &opts)
                .ok_or_else(|| anyhow!("Skia could not make a Metal context"))?;
            Ok(Gpu { ctx, device_name: device.name().to_string(), vt: Default::default(), _device: device, _queue: queue })
        }

        /// The MTLDevice, for the texture cache VideoToolbox frames are wrapped through.
        pub fn device(&self) -> *mut std::ffi::c_void {
            self._device.as_ptr() as *mut _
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
