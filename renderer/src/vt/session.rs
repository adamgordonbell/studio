//! A VTDecompressionSession driven directly: compressed samples in (as the container stores them), IOSurface-backed
//! CVPixelBuffers out, in decode order. libavcodec's VideoToolbox hwaccel is not used: it leaves `FullRangeVideo`
//! off the format description, and full-range streams then come back a level out on half their samples.
use anyhow::{bail, ensure, Result};
use objc2_core_foundation::{CFBoolean, CFData, CFMutableDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_core_media::{
    kCMFormatDescriptionExtension_FullRangeVideo, kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms,
    CMBlockBuffer, CMSampleBuffer, CMSampleTimingInfo, CMTime, CMTimeFlags, CMVideoFormatDescription,
    CMVideoFormatDescriptionCreate,
};
use objc2_core_video::{
    kCVPixelBufferIOSurfacePropertiesKey, kCVPixelBufferMetalCompatibilityKey, kCVPixelBufferPixelFormatTypeKey,
    CVImageBuffer, CVPixelBuffer,
};
use objc2_video_toolbox::{
    kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder,
    kVTVideoDecoderSpecification_EnableHardwareAcceleratedVideoDecoder, VTDecodeFrameFlags, VTDecodeInfoFlags,
    VTDecompressionOutputCallbackRecord, VTDecompressionSession, VTIsHardwareDecodeSupported,
    VTRegisterSupplementalVideoDecoderIfAvailable, VTSessionCopyProperty,
};
use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::Mutex;

/// What the session is given to decode.
pub struct Config<'a> {
    /// the sample entry's four-character code: avc1, hvc1, vp09
    pub codec: [u8; 4],
    /// the configuration box's name and bytes: avcC, hvcC, vpcC
    pub atom: &'a str,
    pub extradata: &'a [u8],
    pub width: i32,
    pub height: i32,
    pub full_range: bool,
    /// the CVPixelBuffer format asked for (420v, 420f, x420, xf20)
    pub format: u32,
}

/// A decoded frame: the tag its sample was sent with, and the buffer (None: VideoToolbox failed on it).
type Out = (i64, Option<CFRetained<CVPixelBuffer>>, i32);

pub struct Session {
    session: CFRetained<VTDecompressionSession>,
    format: CFRetained<CMVideoFormatDescription>,
    out: *mut Mutex<Vec<Out>>,
    pub hardware: bool,
}
// The session is made on the render thread (so a refusal can fall back to ffmpeg there) and then used by one
// decoder thread; the callback's queue is behind a mutex.
unsafe impl Send for Session {}

unsafe extern "C-unwind" fn on_frame(
    refcon: *mut c_void,
    frame: *mut c_void,
    status: i32,
    _flags: VTDecodeInfoFlags,
    image: *mut CVImageBuffer,
    _pts: CMTime,
    _duration: CMTime,
) {
    let q = &*(refcon as *const Mutex<Vec<Out>>);
    let pb = if status == 0 { NonNull::new(image).map(|p| CFRetained::retain(p)) } else { None };
    q.lock().unwrap().push((frame as i64, pb, status));
}

fn fourcc(c: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*c)
}

/// VP9 (and AV1) decoders are not registered until asked for (macOS 11+); before this, VideoToolbox says it
/// cannot decode them.
pub fn register_supplemental(codec: &[u8; 4]) -> bool {
    unsafe {
        VTRegisterSupplementalVideoDecoderIfAvailable(fourcc(codec));
        VTIsHardwareDecodeSupported(fourcc(codec))
    }
}

impl Session {
    pub fn new(c: &Config) -> Result<Session> {
        unsafe {
            let atoms = CFMutableDictionary::<CFString, CFType>::empty();
            atoms.add(&CFString::from_str(c.atom), &CFData::from_bytes(c.extradata));
            let ext = CFMutableDictionary::<CFString, CFType>::empty();
            ext.add(kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms, &atoms);
            if c.full_range {
                // Without this a full-range stream is decoded as if video-range and stretched back: off by one.
                ext.add(kCMFormatDescriptionExtension_FullRangeVideo, CFBoolean::new(true));
            }
            let mut format: *const CMVideoFormatDescription = ptr::null();
            let r = CMVideoFormatDescriptionCreate(
                None,
                fourcc(&c.codec),
                c.width,
                c.height,
                Some(ext.as_opaque()),
                NonNull::from(&mut format),
            );
            ensure!(r == 0 && !format.is_null(), "CMVideoFormatDescriptionCreate: {r}");
            let format = CFRetained::from_raw(NonNull::new_unchecked(format as *mut CMVideoFormatDescription));

            let spec = CFMutableDictionary::<CFString, CFType>::empty();
            spec.add(kVTVideoDecoderSpecification_EnableHardwareAcceleratedVideoDecoder, CFBoolean::new(true));
            let attrs = CFMutableDictionary::<CFString, CFType>::empty();
            attrs.add(kCVPixelBufferIOSurfacePropertiesKey, &CFMutableDictionary::<CFString, CFType>::empty());
            attrs.add(kCVPixelBufferMetalCompatibilityKey, CFBoolean::new(true));
            attrs.add(kCVPixelBufferPixelFormatTypeKey, &CFNumber::new_i64(c.format as i64));

            let out = Box::into_raw(Box::new(Mutex::new(Vec::new())));
            let record = VTDecompressionOutputCallbackRecord {
                decompressionOutputCallback: Some(on_frame),
                decompressionOutputRefCon: out as *mut c_void,
            };
            let mut session: *mut VTDecompressionSession = ptr::null_mut();
            let r = VTDecompressionSession::create(
                None,
                &format,
                Some(spec.as_opaque()),
                Some(attrs.as_opaque()),
                &record,
                NonNull::from(&mut session),
            );
            if r != 0 || session.is_null() {
                drop(Box::from_raw(out));
                bail!("VTDecompressionSessionCreate: {r}");
            }
            let session = CFRetained::from_raw(NonNull::new_unchecked(session));
            let mut using: *const CFBoolean = ptr::null();
            VTSessionCopyProperty(
                &session,
                kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder,
                None,
                &mut using as *mut _ as *mut c_void,
            );
            let hardware = match NonNull::new(using as *mut CFBoolean) {
                Some(p) => CFRetained::from_raw(p).as_bool(),
                None => false,
            };
            Ok(Session { session, format, out, hardware })
        }
    }

    /// Decode one access unit, synchronously: its frame (and no other's) is in `take()` when this returns.
    /// `tag` comes back with the frame.
    pub fn decode(&self, data: &[u8], tag: i64) -> i32 {
        unsafe {
            let mut bb: *mut CMBlockBuffer = ptr::null_mut();
            let r = CMBlockBuffer::create_with_memory_block(
                None,
                ptr::null_mut(),
                data.len(),
                None,
                ptr::null(),
                0,
                data.len(),
                1,
                NonNull::from(&mut bb),
            );
            let Some(bb) = NonNull::new(bb).filter(|_| r == 0).map(|p| CFRetained::from_raw(p)) else { return r };
            let r = CMBlockBuffer::replace_data_bytes(NonNull::from(data).cast(), &bb, 0, data.len());
            if r != 0 {
                return r;
            }
            let t = CMTime { value: tag, timescale: 90000, flags: CMTimeFlags::Valid, epoch: 0 };
            let none = CMTime { value: 0, timescale: 0, flags: CMTimeFlags(0), epoch: 0 };
            let timing = CMSampleTimingInfo { duration: none, presentationTimeStamp: t, decodeTimeStamp: t };
            let size = data.len();
            let mut sb: *mut CMSampleBuffer = ptr::null_mut();
            let r = CMSampleBuffer::create_ready(
                None,
                Some(&bb),
                Some(&self.format),
                1,
                1,
                &timing,
                1,
                &size,
                NonNull::from(&mut sb),
            );
            let Some(sb) = NonNull::new(sb).filter(|_| r == 0).map(|p| CFRetained::from_raw(p)) else { return r };
            let mut info = VTDecodeInfoFlags(0);
            self.session.decode_frame(&sb, VTDecodeFrameFlags(0), tag as *mut c_void, &mut info)
        }
    }

    /// Frames decoded since the last call.
    pub fn take(&self) -> Vec<Out> {
        unsafe { &*self.out }.lock().unwrap().drain(..).collect()
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        unsafe {
            self.session.wait_for_asynchronous_frames();
            self.session.invalidate();
            drop(Box::from_raw(self.out));
        }
    }
}
