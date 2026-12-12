//! A decoded CVPixelBuffer as a Skia image, with no copy: CVMetalTextureCache gives a Metal texture per plane
//! (a view of the buffer's IOSurface), and Skia takes the two as a planar image it converts to RGB in the
//! fragment shader, with the same matrices as the planes ffmpeg's frames are uploaded to (gpu.rs).
//!
//! What has to match the upload path, and so Remotion:
//! - 8-bit (NV12): nothing to do; the samples are the ones ffmpeg decodes, bit for bit.
//! - 10-bit (P010): Chrome cuts ten bits to eight by dropping the low two, and the upload path does that on the
//!   CPU (decode::narrow). Here a pass on the GPU writes the truncated planes to 8-bit textures, and those are
//!   the image. Sampling the 16-bit planes directly would filter first and round, a level out.
//! - Mipmaps: a wrapped plane has none. A picture drawn small is first drawn at its own size to an RGB texture
//!   that has them.
use super::{Surface, NV12_FULL, NV12_VIDEO, P010_FULL, P010_VIDEO};
use crate::decode::Meta;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_core_foundation::CFRetained;
use objc2_core_video::{
    CVMetalTexture, CVMetalTextureCache, CVMetalTextureGetTexture, CVPixelBufferGetHeightOfPlane,
    CVPixelBufferGetPixelFormatType, CVPixelBufferGetWidthOfPlane,
};
use objc2_metal::{MTLDevice, MTLPixelFormat};
use skia_safe::gpu::{self, mtl, BackendTexture, DirectContext, Mipmapped, SurfaceOrigin};
use skia_safe::yuva_info::{PlaneConfig, Subsampling};
use skia_safe::{
    AlphaType, BlendMode, ColorType, Data, FilterMode, Image, ImageInfo, MipmapMode, Paint, RuntimeEffect,
    SamplingOptions, TileMode, YUVAInfo, YUVColorSpace,
};
use std::ffi::c_void;
use std::ptr::{self, NonNull};

/// 16-bit samples with the ten bits at the top, to the 8-bit value Chrome shows: floor(v10 / 4). A sample reads
/// as v16 / 65535 and v16 = 64 × v10, so × 65535/256 gives v10 / 4, whose fraction is a multiple of a quarter;
/// the eighth added keeps a whole number that arrives a hair low (a 16-bit float `half` on Apple GPUs) from
/// flooring to the level below.
const NARROW: &str = "
uniform shader src;
uniform half4 pick;
half4 main(float2 p) {
    float4 c = float4(src.eval(p));
    float4 v = floor(c * 255.99609375 + 0.125) / 255.0;
    // luma is the alpha of an alpha-only texture; chroma is red and green
    return half4(half(mix(v.r, v.a, float(pick.a))), half(v.g), 0.0, 1.0);
}";

#[derive(Default)]
pub struct Bridge {
    cache: Option<CFRetained<CVMetalTextureCache>>,
    narrow: Option<RuntimeEffect>,
}

impl Bridge {
    /// `device`: the MTLDevice Skia draws on. Returns None (after saying why) when the frame cannot be wrapped.
    pub fn image(
        &mut self,
        ctx: &mut DirectContext,
        device: *mut c_void,
        m: &Meta,
        s: &Surface,
        mips: bool,
    ) -> Option<Image> {
        match self.wrap(ctx, device, m, s, mips) {
            Ok(i) => Some(i),
            Err(e) => {
                eprintln!("✗ VideoToolbox ({}): {e}", m.path);
                None
            }
        }
    }

    fn cache(&mut self, device: *mut c_void) -> Result<CFRetained<CVMetalTextureCache>, String> {
        if self.cache.is_none() {
            let device = unsafe { &*(device as *const ProtocolObject<dyn MTLDevice>) };
            let mut cache: *mut CVMetalTextureCache = ptr::null_mut();
            let r = unsafe { CVMetalTextureCache::create(None, None, device, None, NonNull::from(&mut cache)) };
            let cache = NonNull::new(cache).filter(|_| r == 0).ok_or(format!("CVMetalTextureCacheCreate: {r}"))?;
            self.cache = Some(unsafe { CFRetained::from_raw(cache) });
        }
        Ok(self.cache.clone().unwrap())
    }

    /// One plane of the buffer as a Metal texture, described to Skia. The CVMetalTexture is held by the frame.
    fn plane(
        cache: &CVMetalTextureCache,
        s: &Surface,
        plane: usize,
        format: MTLPixelFormat,
    ) -> Result<BackendTexture, String> {
        let (w, h) = (CVPixelBufferGetWidthOfPlane(&s.pb, plane), CVPixelBufferGetHeightOfPlane(&s.pb, plane));
        let mut tex: *mut CVMetalTexture = ptr::null_mut();
        let r = unsafe {
            CVMetalTextureCache::create_texture_from_image(
                None,
                cache,
                &s.pb,
                None,
                format,
                w,
                h,
                plane,
                NonNull::from(&mut tex),
            )
        };
        let tex = NonNull::new(tex).filter(|_| r == 0).ok_or(format!("no Metal texture for plane {plane}: {r}"))?;
        let tex = unsafe { CFRetained::from_raw(tex) };
        let mtl_tex = CVMetalTextureGetTexture(&tex).ok_or("the CVMetalTexture has no texture")?;
        let bt = unsafe {
            let info = mtl::TextureInfo::new(Retained::as_ptr(&mtl_tex) as mtl::Handle);
            gpu::backend_textures::make_mtl((w as i32, h as i32), Mipmapped::No, &info, "")
        };
        s.hold(tex);
        Ok(bt)
    }

    fn planar(ctx: &mut DirectContext, m: &Meta, y: &BackendTexture, uv: &BackendTexture) -> Result<Image, String> {
        let space = match (m.bt601, m.full_range) {
            (true, true) => YUVColorSpace::JPEG_Full,
            (true, false) => YUVColorSpace::Rec601_Limited,
            (false, true) => YUVColorSpace::Rec709_Full,
            (false, false) => YUVColorSpace::Rec709_Limited,
        };
        let info = YUVAInfo::new((m.width, m.height), PlaneConfig::Y_UV, Subsampling::S420, space, None, None)
            .ok_or("bad YUVAInfo")?;
        let yuva = gpu::YUVABackendTextures::new(&info, &[y.clone(), uv.clone()], SurfaceOrigin::TopLeft)
            .ok_or("Skia rejected the plane textures")?;
        gpu::images::texture_from_yuva_textures(ctx, &yuva, None).ok_or("no image from the plane textures".into())
    }

    /// A 16-bit plane truncated into a new 8-bit texture. The surface is held by the frame: its texture is the
    /// image's plane.
    fn narrowed(
        &mut self,
        ctx: &mut DirectContext,
        s: &Surface,
        plane: &BackendTexture,
        chroma: bool,
    ) -> Result<BackendTexture, String> {
        if self.narrow.is_none() {
            self.narrow = Some(RuntimeEffect::make_for_shader(NARROW, None)?);
        }
        let (src_ct, dst_ct) = if chroma {
            (ColorType::R16G16UNorm, ColorType::R8G8UNorm)
        } else {
            (ColorType::A16UNorm, ColorType::R8UNorm)
        };
        let src_at = if chroma { AlphaType::Opaque } else { AlphaType::Premul };
        let src = gpu::images::borrow_texture_from(ctx, plane, SurfaceOrigin::TopLeft, src_ct, src_at, None)
            .ok_or("Skia rejected a 16-bit plane")?;
        let nearest = SamplingOptions::new(FilterMode::Nearest, MipmapMode::None);
        let child = src.to_shader((TileMode::Clamp, TileMode::Clamp), nearest, None).ok_or("no plane shader")?;
        let pick: [f32; 4] = [0.0, 0.0, 0.0, if chroma { 0.0 } else { 1.0 }];
        let bytes: Vec<u8> = pick.iter().flat_map(|f| f.to_ne_bytes()).collect();
        let shader = self
            .narrow
            .as_ref()
            .unwrap()
            .make_shader(Data::new_copy(&bytes), &[child.into()], None)
            .ok_or("no narrowing shader")?;
        let info = ImageInfo::new((plane.width(), plane.height()), dst_ct, AlphaType::Opaque, None);
        let mut dst = gpu::surfaces::render_target(
            ctx,
            gpu::Budgeted::Yes,
            &info,
            None,
            SurfaceOrigin::TopLeft,
            None,
            false,
            None,
        )
        .ok_or("no 8-bit plane surface")?;
        let mut paint = Paint::default();
        paint.set_shader(shader).set_blend_mode(BlendMode::Src);
        dst.canvas().draw_paint(&paint);
        // flushed here, so the pass is ahead of every draw that reads the texture through the planar image
        let bt = gpu::surfaces::get_backend_texture(&mut dst, skia_safe::surface::BackendHandleAccess::FlushRead)
            .ok_or("no texture behind the 8-bit plane")?;
        s.hold(dst);
        Ok(bt)
    }

    fn wrap(
        &mut self,
        ctx: &mut DirectContext,
        device: *mut c_void,
        m: &Meta,
        s: &Surface,
        mips: bool,
    ) -> Result<Image, String> {
        let cache = self.cache(device)?;
        let format = CVPixelBufferGetPixelFormatType(&s.pb);
        let image = match format {
            NV12_VIDEO | NV12_FULL => {
                let y = Self::plane(&cache, s, 0, MTLPixelFormat::R8Unorm)?;
                let uv = Self::plane(&cache, s, 1, MTLPixelFormat::RG8Unorm)?;
                Self::planar(ctx, m, &y, &uv)?
            }
            P010_VIDEO | P010_FULL => {
                let y = Self::plane(&cache, s, 0, MTLPixelFormat::R16Unorm)?;
                let uv = Self::plane(&cache, s, 1, MTLPixelFormat::RG16Unorm)?;
                let (y, uv) = (self.narrowed(ctx, s, &y, false)?, self.narrowed(ctx, s, &uv, true)?);
                let _ = ctx.flush_and_submit();
                Self::planar(ctx, m, &y, &uv)?
            }
            f => {
                return Err(format!("pixel format {:?} is not NV12 or P010", String::from_utf8_lossy(&f.to_be_bytes())))
            }
        };
        if !mips {
            return Ok(image);
        }
        let info = ImageInfo::new((m.width, m.height), ColorType::BGRA8888, AlphaType::Opaque, None);
        let mut flat = gpu::surfaces::render_target(
            ctx,
            gpu::Budgeted::Yes,
            &info,
            None,
            SurfaceOrigin::TopLeft,
            None,
            true,
            None,
        )
        .ok_or("no surface for the mipmapped copy")?;
        let mut paint = Paint::default();
        paint.set_blend_mode(BlendMode::Src);
        // linear: at 1:1 luma is exact and chroma is interpolated, as when the planar image is drawn
        let linear = SamplingOptions::new(FilterMode::Linear, MipmapMode::None);
        flat.canvas().draw_image_with_sampling_options(&image, (0, 0), linear, Some(&paint));
        Ok(flat.image_snapshot())
    }
}
