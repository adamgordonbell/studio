// One-pass analysis: a recording's stretches decoded once (AVFoundation, the hardware decoder and scaler) and, from
// the same frames, the person matte (as src/tools/helpers/person-matte.swift makes it) and the mouth track's landmarks (as
// src/tools/helpers/mouth-track.swift finds them). src/tools/onepass.ts runs it on Apple silicon when a recording wants both;
// docs/layers.md § One pass has the design and the measurements.
//
//   analyse-onepass <video> [--matte a-b]... [--out <matte.mp4>] [--quality accurate|balanced|fast] [--crf 18]
//                   [--encoder x264|vt] [--compute default|safe] [--width 1920]
//                   [--mouth a-b]... [--mouth-out <lines.jsonl>]
//
// --matte and --mouth are stretches in seconds of the file, each repeated for several: the matte is made over the
// first, the landmarks over the second; a frame in both is decoded once and given to both. Either may be left out.
//
// Out, exactly as the separate helpers write them:
//   stdout          person-matte's contract: {"t": ms} per matte frame written to --out, in order, then its summary
//                   line ({"done", "seconds", "vision_seconds", "size", "mask", "source", "device", "fallback",
//                   "noisy"}), with "mouth": {"done", "vision_seconds", "size"} and "decode": "avfoundation" added
//   --out           the matte: H.264, yuv420p full range, the matte in luma, a keyframe every 30 frames, frame i at
//                   i / 30 s (libx264 at --crf as person-matte; --encoder vt: VideoToolbox, constant quality 65)
//   --mouth-out     mouth-track's lines: {"t", "conf", "face", "inner", "outer"} per frame (no summary)
//
// The matte is person-matte's: the mask scaled to W × H (the source scaled to --width), the median of three frames
// within one stretch, every mask checked for noise and made again on the safe device when it is (the frame is kept
// until its mask is checked). What differs is only the decode: the reader scales to W × H in hardware (VideoToolbox)
// where person-matte has ffmpeg scale with flags=area; the masks differ by under 1/255 on average, at the edges. The
// landmarks see the same W × H frame (mouth-track gives them 960 wide).
//
// Threads: the reader decodes; segmentation and landmarks run at once on two threads, frame by frame; the last
// thread checks, scales, smooths and encodes the matte and writes the lines. Bounded queues keep a few frames in
// flight, so memory stays under 1 GB on 4K.
//
// Timestamps are the ffmpeg -copyts ones the renderer and the separate helpers use. AVFoundation agrees with them
// for a file whose one edit only hides the encoder's delay (any ffmpeg or camera MP4); an edit list that trims
// into a frame, more than one edit, or a rotated picture would not, so for those this exits 3 before doing
// anything ("unsupported: …") and the caller runs the separate helpers. Before a run the first frames' times are
// checked against ffmpeg's.
import AVFoundation
import Accelerate
import CoreML
import CoreVideo
import Foundation
import Vision

func fail(_ msg: String, code: Int32 = 2) -> Never {
    FileHandle.standardError.write("analyse-onepass: \(msg)\n".data(using: .utf8)!)
    exit(code)
}
/// Exit 3: a source this cannot read the way ffmpeg does; the caller uses the separate helpers.
func unsupported(_ why: String) -> Never { fail("unsupported: \(why)", code: 3) }

var args = Array(CommandLine.arguments.dropFirst())
guard let video = args.first, !video.hasPrefix("--") else {
    fail("usage: analyse-onepass <video> [--matte a-b]... --out <matte.mp4> [--mouth a-b]... --mouth-out <file>")
}
args.removeFirst()
var width = 1920
var outPath = ""
var mouthPath = ""
var crf = 18
var encoder = "x264"
var quality = VNGeneratePersonSegmentationRequest.QualityLevel.accurate
var matteRanges: [(Double, Double)] = []
var mouthRanges: [(Double, Double)] = []
var startSafe = false
func range(_ flag: String, _ value: String) -> (Double, Double) {
    let p = value.split(separator: "-").compactMap { Double($0) }
    guard p.count == 2, p[1] > p[0] else { fail("\(flag) \(value): want a-b seconds") }
    return (p[0], p[1])
}
while !args.isEmpty {
    let flag = args.removeFirst()
    guard let value = args.first else { fail("\(flag) wants a value") }
    args.removeFirst()
    switch flag {
    case "--width": width = Int(value) ?? 1920
    case "--out": outPath = value
    case "--mouth-out": mouthPath = value
    case "--crf": crf = Int(value) ?? 18
    case "--encoder":
        guard value == "x264" || value == "vt" else { fail("--encoder \(value): x264 or vt") }
        encoder = value
    case "--quality":
        switch value {
        case "accurate": quality = .accurate
        case "balanced": quality = .balanced
        case "fast": quality = .fast
        default: fail("--quality \(value): accurate, balanced or fast")
        }
    case "--compute": startSafe = value == "safe"
    case "--matte": matteRanges.append(range(flag, value))
    case "--mouth": mouthRanges.append(range(flag, value))
    default: fail("unknown flag \(flag)")
    }
}
if !matteRanges.isEmpty && outPath.isEmpty { fail("--matte wants --out <matte.mp4>") }
if !mouthRanges.isEmpty && mouthPath.isEmpty { fail("--mouth wants --mouth-out <file>") }
if matteRanges.isEmpty && mouthRanges.isEmpty { fail("nothing to do: give --matte or --mouth stretches") }

// ---- the source ----
let asset = AVURLAsset(url: URL(fileURLWithPath: video))
var vtrack: AVAssetTrack?
var natural = CGSize.zero
var transform = CGAffineTransform.identity
var segments: [AVAssetTrackSegment] = []
do {
    let sem = DispatchSemaphore(value: 0)
    Task {
        if let t = try? await asset.loadTracks(withMediaType: .video).first {
            vtrack = t
            natural = (try? await t.load(.naturalSize)) ?? .zero
            transform = (try? await t.load(.preferredTransform)) ?? .identity
            segments = (try? await t.load(.segments)) ?? []
        }
        sem.signal()
    }
    sem.wait()
}
guard let track = vtrack, natural.width > 0 else { fail("\(video): no video track") }
if transform != .identity { unsupported("a rotated picture (ffmpeg turns it upright; this would not)") }
let shown = segments.filter { !$0.isEmpty }
if shown.count != 1 { unsupported("an edit list of \(shown.count) edits") }
/// Where the file's one edit starts on its timeline: AVFoundation hands out a frame for an empty edit before it,
/// which ffmpeg does not have.
let editStartMs = shown[0].timeMapping.target.start.seconds * 1000
let srcW = Int(natural.width), srcH = Int(natural.height)
let W = min(width, srcW) & ~1
let H = Int((Double(srcH) * Double(W) / Double(srcW) / 2).rounded()) * 2

func reader(from: Double?, to: Double?) -> (AVAssetReader, AVAssetReaderTrackOutput) {
    guard let r = try? AVAssetReader(asset: asset) else { fail("\(video): cannot read") }
    let out = AVAssetReaderTrackOutput(track: track, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: W,
        kCVPixelBufferHeightKey as String: H,
        kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
    ])
    out.alwaysCopiesSampleData = false
    r.add(out)
    if let a = from, let b = to {
        r.timeRange = CMTimeRange(start: CMTime(seconds: a, preferredTimescale: 90000),
                                  end: CMTime(seconds: b, preferredTimescale: 90000))
    }
    guard r.startReading() else { fail("reader: \(String(describing: r.error))") }
    return (r, out)
}

/// The first `n` frames' times (ms) as ffmpeg -copyts gives them (showinfo, as the separate helpers read them).
func ffmpegFirst(_ n: Int) -> [Double] {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    p.arguments = ["ffmpeg", "-hide_banner", "-nostats", "-nostdin", "-loglevel", "info", "-copyts", "-i", video,
                   "-map", "0:v:0", "-an", "-sn", "-fps_mode", "passthrough", "-frames:v", "\(n)",
                   "-vf", "showinfo=checksum=0", "-f", "null", "-"]
    let se = Pipe()
    p.standardOutput = FileHandle.nullDevice
    p.standardError = se
    p.standardInput = FileHandle.nullDevice
    do { try p.run() } catch { fail("ffmpeg: \(error)") }
    let text = String(decoding: se.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    p.waitUntilExit()
    var tb = 0.0
    var out: [Double] = []
    for line in text.split(separator: "\n") where line.contains("Parsed_showinfo") {
        if let r = line.range(of: "in time_base: ") {
            let f = line[r.upperBound...].prefix { $0 != "," && $0 != " " }.split(separator: "/")
            if f.count == 2, let a = Double(f[0]), let b = Double(f[1]) { tb = a / b * 1000 }
        } else if let r = line.range(of: " pts:") {
            let v = line[r.upperBound...].drop { $0 == " " }.prefix { $0 != " " }
            out.append((Double(v) ?? 0) * tb)
        }
    }
    return out
}

// The file's first frames, by both: the same times, or this file is not one to read this way.
do {
    let want = ffmpegFirst(3)
    let (r, out) = reader(from: nil, to: nil)
    var got: [Double] = []
    while got.count < want.count, let sb = out.copyNextSampleBuffer() {
        guard CMSampleBufferGetImageBuffer(sb) != nil else { continue }
        let t = CMSampleBufferGetPresentationTimeStamp(sb).seconds * 1000
        if t >= editStartMs - 1 { got.append(t) }
    }
    r.cancelReading()
    if want.isEmpty || got.count != want.count || zip(want, got).contains(where: { abs($0 - $1) > 0.5 }) {
        let f = { (a: [Double]) in a.map { String(format: "%.3f", $0) }.joined(separator: ", ") }
        unsupported("the first frames' times differ from ffmpeg's (\(f(want)) against \(f(got)))")
    }
}

// ---- a small bounded queue ----
final class Queue<T> {
    private var items: [T] = []
    private var closed = false
    private let cap: Int
    private let c = NSCondition()
    init(_ cap: Int) { self.cap = cap }
    func put(_ x: T) {
        c.lock(); while items.count >= cap { c.wait() }; items.append(x); c.broadcast(); c.unlock()
    }
    func close() { c.lock(); closed = true; c.broadcast(); c.unlock() }
    func take() -> T? {
        c.lock(); defer { c.unlock() }
        while items.isEmpty && !closed { c.wait() }
        if items.isEmpty { return nil }
        let x = items.removeFirst()
        c.broadcast()
        return x
    }
}

// ---- noise check and the safe device: person-matte.swift's, unchanged (src/tools/matte-check.ts has the measure
// and the calibration) ----
let NOISE_REGIONS = 40
let PERSON_COVER = 0.005

func regions(_ small: [UInt8], _ cw: Int, _ ch: Int, _ level: UInt8) -> Int {
    var seen = [Bool](repeating: false, count: cw * ch)
    var stack: [Int] = []
    var n = 0
    for s in 0..<(cw * ch) where !seen[s] {
        let on = small[s] >= level
        var area = 0
        seen[s] = true
        stack.append(s)
        while let i = stack.popLast() {
            area += 1
            let x = i % cw, y = i / cw
            for j in [x > 0 ? i - 1 : -1, x < cw - 1 ? i + 1 : -1, y > 0 ? i - cw : -1, y < ch - 1 ? i + cw : -1]
            where j >= 0 && !seen[j] && (small[j] >= level) == on {
                seen[j] = true
                stack.append(j)
            }
        }
        if area >= 4 { n += 1 }
    }
    return n
}

func maskCheck(_ pb: CVPixelBuffer) -> (regions: Int, cover: Double) {
    let cw = 384, ch = 216
    CVPixelBufferLockBaseAddress(pb, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
    let mw = CVPixelBufferGetWidth(pb), mh = CVPixelBufferGetHeight(pb), rb = CVPixelBufferGetBytesPerRow(pb)
    let base = CVPixelBufferGetBaseAddress(pb)!
    var small = [UInt8](repeating: 0, count: cw * ch)
    for ty in 0..<ch {
        let y0 = ty * mh / ch, y1 = max(y0 + 1, (ty + 1) * mh / ch)
        for tx in 0..<cw {
            let x0 = tx * mw / cw, x1 = max(x0 + 1, (tx + 1) * mw / cw)
            var sum: Float = 0
            for y in y0..<y1 {
                let r = base.advanced(by: y * rb).assumingMemoryBound(to: UInt8.self)
                for x in x0..<x1 { sum += Float(r[x]) }
            }
            small[ty * cw + tx] = UInt8(sum / Float((y1 - y0) * (x1 - x0)))
        }
    }
    let cover = Double(small.reduce(0) { $0 + ($1 >= 128 ? 1 : 0) }) / Double(cw * ch)
    return (max(regions(small, cw, ch, 128), regions(small, cw, ch, 32)), cover)
}

@discardableResult
func useSafeDevice(_ req: VNRequest, cpu: Bool = false) -> String {
    if #available(macOS 14.0, *), let devs = try? req.supportedComputeStageDevices[.main], !devs.isEmpty {
        let lowPower = devs.first { if case .gpu(let g) = $0 { return g.metalDevice.isLowPower } else { return false } }
        let onCPU = devs.first { if case .cpu = $0 { return true } else { return false } }
        let d = (cpu ? (onCPU ?? lowPower) : (lowPower ?? onCPU)) ?? devs.last!
        req.setComputeDevice(d, for: .main)
        switch d {
        case .cpu: return "cpu"
        case .gpu(let g): return g.metalDevice.name
        default: return "\(d)"
        }
    }
    req.usesCPUOnly = true
    return "cpu"
}

/// Where segmentation runs: the default device until a mask from it is noise, then the safe device, then the CPU.
/// Set by the output thread, which checks the masks; read by the segmentation thread before each frame.
enum Device: Int { case standard = 0, safe = 1, cpu = 2 }
final class DeviceState {
    private let l = NSLock()
    private var d: Device
    init(_ d: Device) { self.d = d }
    var value: Device { l.lock(); defer { l.unlock() }; return d }
    func atLeast(_ x: Device) { l.lock(); if x.rawValue > d.rawValue { d = x }; l.unlock() }
}
let segDevice = DeviceState(startSafe ? .safe : .standard)

func segRequest(_ dev: Device) -> (VNGeneratePersonSegmentationRequest, String) {
    let r = VNGeneratePersonSegmentationRequest()
    r.qualityLevel = quality
    r.outputPixelFormat = kCVPixelFormatType_OneComponent8
    let name = dev == .standard ? "default" : useSafeDevice(r, cpu: dev == .cpu)
    return (r, name)
}

// ---- the outputs ----
var enc: Process?
var encIn: FileHandle?
if !matteRanges.isEmpty {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    let codec = encoder == "vt"
        // VideoToolbox's constant quality: 65 keeps the edges within 2/255 of x264's at --crf 18 (docs/layers.md)
        ? ["-c:v", "h264_videotoolbox", "-q:v", "65", "-realtime", "0", "-g", "30"]
        : ["-c:v", "libx264", "-preset", "medium", "-crf", "\(crf)", "-g", "30"]
    p.arguments = ["ffmpeg", "-hide_banner", "-nostats", "-loglevel", "error", "-y",
                   "-f", "rawvideo", "-pix_fmt", "gray", "-s", "\(W)x\(H)", "-framerate", "30", "-i", "-",
                   "-vf", "scale=in_range=full:out_range=full,format=yuv420p"] + codec +
        ["-color_range", "pc", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
         "-movflags", "+faststart", outPath]
    let pi = Pipe()
    p.standardInput = pi
    p.standardOutput = FileHandle.nullDevice
    do { try p.run() } catch { fail("ffmpeg: \(error)") }
    enc = p
    encIn = pi.fileHandleForWriting
}
var mouthOut: FileHandle?
if !mouthRanges.isEmpty {
    FileManager.default.createFile(atPath: mouthPath, contents: nil)
    guard let h = FileHandle(forWritingAtPath: mouthPath) else { fail("cannot write \(mouthPath)") }
    mouthOut = h
}
let stdout = FileHandle.standardOutput

func r4(_ v: Double) -> Double { v.isFinite ? (v * 10000).rounded() / 10000 : 0 }
func points(_ r: VNFaceLandmarkRegion2D?) -> [Double] {
    // normalised to the image, origin bottom-left: flip to top-left
    guard let r = r else { return [] }
    return r.pointsInImage(imageSize: CGSize(width: 1, height: 1)).flatMap { [r4(Double($0.x)), r4(1 - Double($0.y))] }
}

// ---- the frames ----
/// A decoded frame and what it is for: the matte stretch it is in (an index into matteRanges), whether it is in a
/// mouth stretch (and which).
struct Frame { var t: Double; var pb: CVPixelBuffer; var matte: Int?; var mouth: Int? }
/// A frame analysed: its mask (and the device that made it), its mouth line. The frame stays with it until the mask
/// is checked, so a mask of noise can be made again.
struct Analysed { var f: Frame; var mask: CVPixelBuffer?; var device: Device; var deviceName: String; var mouth: [String: Any]? }

/// ms → the index of the stretch holding it, as the separate helpers cut a stretch: from a frame at its start (a ms
/// of slack, as their `-ss` check) to before its end.
func which(_ rs: [(Double, Double)], _ t: Double) -> Int? {
    rs.firstIndex { t >= $0.0 * 1000 - 1 && t < $0.1 * 1000 }
}
/// What is decoded: every stretch of either kind, merged (closer than a second: decoded through, not sought).
let decodeRanges: [(Double, Double)] = {
    var out: [(Double, Double)] = []
    for r in (matteRanges + mouthRanges).sorted(by: { $0.0 < $1.0 }) {
        if let last = out.last, r.0 <= last.1 + 1 { out[out.count - 1].1 = max(last.1, r.1) } else { out.append(r) }
    }
    return out
}()

let t0 = Date()
let decoded = Queue<Frame>(3)
let toSeg = Queue<Frame>(1)
let fromSeg = Queue<(CVPixelBuffer?, Device, String)>(1)
let analysed = Queue<Analysed>(4)
var segSeconds = 0.0
var lmSeconds = 0.0
var redoSeconds = 0.0
var maskSize = (0, 0)

// decode: each merged stretch from a second before it (the reader stamps a frame it cuts into with the cut's time;
// a second early, that frame falls before the stretch and is dropped), every frame inside a stretch passed on
let decodeThread = Thread {
    for (a, b) in decodeRanges {
        let (r, out) = reader(from: max(0, a - 1), to: b + 0.5)
        while let sb = out.copyNextSampleBuffer() {
            guard let pb = CMSampleBufferGetImageBuffer(sb) else { continue }
            let t = CMSampleBufferGetPresentationTimeStamp(sb).seconds * 1000
            if t < editStartMs - 1 || t < a * 1000 - 1 { continue }
            if t >= b * 1000 { break }
            let m = which(matteRanges, t), k = which(mouthRanges, t)
            if m == nil && k == nil { continue }
            decoded.put(Frame(t: t, pb: pb, matte: m, mouth: k))
        }
        if r.status == .failed { fail("reader: \(String(describing: r.error))") }
        r.cancelReading()
    }
    decoded.close()
}

// segmentation: one request and one sequence handler per matte stretch (Vision keeps state between a video's
// frames), as person-matte; a new pair when the output thread moves it to a safer device
let segThread = Thread {
    var stretch = -1
    var dev = Device.standard
    var seq = VNSequenceRequestHandler()
    var req: VNGeneratePersonSegmentationRequest?
    var name = "default"
    while let f = toSeg.take() {
        let want = segDevice.value
        if req == nil || f.matte != stretch || want != dev {
            stretch = f.matte ?? -1
            dev = want
            seq = VNSequenceRequestHandler()
            (req, name) = segRequest(dev)
        }
        let tv = Date()
        do { try seq.perform([req!], on: f.pb) } catch { fail("Vision: \(error)") }
        segSeconds += Date().timeIntervalSince(tv)
        fromSeg.put((req!.results?.first?.pixelBuffer, dev, name))
    }
}

// landmarks (here) and segmentation (its thread) on the same frame at once
let analyseThread = Thread {
    var last: VNFaceObservation?
    var sinceSearch = 0
    var stretch = -1
    while let f = decoded.take() {
        if f.matte != nil { toSeg.put(f) }
        var line: [String: Any]?
        if let k = f.mouth {
            // the face found on one frame is the next one's starting point; afresh every 15 frames, on losing the
            // face, and at each stretch (as mouth-track)
            if k != stretch { stretch = k; last = nil; sinceSearch = 0 }
            let req = VNDetectFaceLandmarksRequest()
            if let l = last, sinceSearch < 15 {
                req.inputFaceObservations = [VNFaceObservation(boundingBox: l.boundingBox)]
                sinceSearch += 1
            } else {
                sinceSearch = 0
            }
            let tv = Date()
            try? VNImageRequestHandler(cvPixelBuffer: f.pb, options: [:]).perform([req])
            lmSeconds += Date().timeIntervalSince(tv)
            // the biggest face is the speaker's
            let face = (req.results ?? []).max { $0.boundingBox.width < $1.boundingBox.width }
            var l: [String: Any] = ["t": (f.t * 1000).rounded() / 1000]
            if let fc = face, let lm = fc.landmarks, lm.innerLips != nil {
                let b = fc.boundingBox
                l["conf"] = r4(Double(fc.confidence))
                l["face"] = [r4(b.minX), r4(1 - b.maxY), r4(b.width), r4(b.height)]
                l["inner"] = points(lm.innerLips)
                l["outer"] = points(lm.outerLips)
                last = fc
            } else {
                last = nil
                sinceSearch = 0
            }
            line = l
        }
        var a = Analysed(f: f, mask: nil, device: .standard, deviceName: "default", mouth: line)
        if f.matte != nil, let s = fromSeg.take() {
            a.mask = s.0
            a.device = s.1
            a.deviceName = s.2
        }
        analysed.put(a)
    }
    toSeg.close()
    analysed.close()
}

// ---- the output thread's matte: check, redo, scale, median, encode ----
var matteFrames = 0
var mouthFrames = 0
var deviceUsed = startSafe ? segRequest(.safe).1 : "default"
var fallback = false
var noisy = 0
var emptyChecks = 0

/// The mask of one frame made again on `dev`, alone (an image handler: the sequence's state is the noisy device's).
func redo(_ pb: CVPixelBuffer, _ dev: Device) -> (CVPixelBuffer?, String) {
    let (r, name) = segRequest(dev)
    let tv = Date()
    try? VNImageRequestHandler(cvPixelBuffer: pb, options: [:]).perform([r])
    redoSeconds += Date().timeIntervalSince(tv)
    return (r.results?.first?.pixelBuffer, name)
}

/// person-matte's check of one frame's mask, made on `dev`: noise, or an empty mask where the safe device finds a
/// person (the first few only), moves the run to the safe device, and this frame is made again there; noise there
/// too, to the CPU.
func checked(_ a: Analysed) -> CVPixelBuffer? {
    var mask = a.mask
    var name = a.deviceName
    let check = mask.map(maskCheck) ?? (regions: 1, cover: 0)
    var wrong = check.regions > NOISE_REGIONS
    if a.device == .standard && !wrong && check.cover == 0 && emptyChecks < 3 {
        emptyChecks += 1
        let (other, _) = redo(a.f.pb, .safe)
        if let m = other, maskCheck(m).cover >= PERSON_COVER { wrong = true }
    }
    if wrong && a.device == .standard {
        fallback = true
        segDevice.atLeast(.safe)
        (mask, name) = redo(a.f.pb, segDevice.value)
    }
    if wrong && name != "cpu", let m = mask, maskCheck(m).regions > NOISE_REGIONS {
        segDevice.atLeast(.cpu)
        (mask, name) = redo(a.f.pb, .cpu)
    }
    if wrong, let m = mask, maskCheck(m).regions > NOISE_REGIONS { noisy += 1 }
    if name != "default" { deviceUsed = name }
    return mask
}

/// Vision's mask (OneComponent8, its own size) scaled to W × H.
func scaled(_ pb: CVPixelBuffer) -> [UInt8] {
    CVPixelBufferLockBaseAddress(pb, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
    var src = vImage_Buffer(data: CVPixelBufferGetBaseAddress(pb)!, height: vImagePixelCount(CVPixelBufferGetHeight(pb)),
                            width: vImagePixelCount(CVPixelBufferGetWidth(pb)), rowBytes: CVPixelBufferGetBytesPerRow(pb))
    maskSize = (Int(src.width), Int(src.height))
    var px = [UInt8](repeating: 0, count: W * H)
    px.withUnsafeMutableBytes { raw in
        var dst = vImage_Buffer(data: raw.baseAddress!, height: vImagePixelCount(H), width: vImagePixelCount(W), rowBytes: W)
        _ = vImageScale_Planar8(&src, &dst, nil, vImage_Flags(kvImageHighQualityResampling))
    }
    return px
}

struct Matte { var t: Double; var px: [UInt8] }
/// The matte kept to the person: what is detached from them goes (a passer-by, a ghost of the background at 10–40%,
/// specks). At a quarter of W × H the matte's pixels over half are split into 4-connected regions; the largest is
/// kept, with any other at least GATE_MIN of its size (a second person, a hand Vision has cut off at the wrist).
/// The kept regions, grown by 6 (24 px) and softened over 3 × 3, scale the matte; with one region or none it is
/// unchanged. Vision .accurate gated so beats RVM on its worst background ghost (0.46% of the person's area
/// against 1.4%; .balanced ungated left 7.4%), at about 2 ms a frame.
let GATE_MIN = 0.15
func gate(_ o: inout [UInt8]) {
    let qw = (W + 3) / 4, qh = (H + 3) / 4, n = qw * qh
    var lab = [Int32](repeating: 0, count: n)
    var on = [Bool](repeating: false, count: n)
    for y in 0..<qh { for x in 0..<qw { on[y * qw + x] = o[(y * 4) * W + x * 4] > 127 } }
    var sizes: [Int] = [0]
    var stack: [Int] = []
    for s in 0..<n where on[s] && lab[s] == 0 {
        let id = Int32(sizes.count)
        var size = 0
        lab[s] = id; stack.append(s)
        while let p = stack.popLast() {
            size += 1
            let x = p % qw, y = p / qw
            for q in [x > 0 ? p - 1 : -1, x < qw - 1 ? p + 1 : -1, y > 0 ? p - qw : -1, y < qh - 1 ? p + qw : -1]
            where q >= 0 && on[q] && lab[q] == 0 {
                lab[q] = id; stack.append(q)
            }
        }
        sizes.append(size)
    }
    guard sizes.count > 2 else { return }
    let floor = GATE_MIN * Double(sizes.max()!)
    var g = [Float](repeating: 0, count: n)
    for i in 0..<n where lab[i] > 0 && Double(sizes[Int(lab[i])]) >= floor { g[i] = 1 }
    for _ in 0..<6 {  // grown by one 4-neighbour each pass: within 6 steps
        let k = g
        for y in 0..<qh { for x in 0..<qw where k[y * qw + x] == 0 {
            let p = y * qw + x
            if (x > 0 && k[p - 1] > 0) || (x < qw - 1 && k[p + 1] > 0) || (y > 0 && k[p - qw] > 0) || (y < qh - 1 && k[p + qw] > 0) { g[p] = 1 }
        } }
    }
    let k = g  // 3 × 3 mean, the edge row repeated beyond it
    for y in 0..<qh { for x in 0..<qw {
        var s: Float = 0
        for dy in -1...1 { for dx in -1...1 { s += k[min(max(y + dy, 0), qh - 1) * qw + min(max(x + dx, 0), qw - 1)] } }
        g[y * qw + x] = s / 9
    } }
    for y in 0..<H { let row = (y / 4) * qw; for x in 0..<W {
        let v = g[row + x / 4]
        if v < 1 { o[y * W + x] = UInt8(Float(o[y * W + x]) * v) }
    } }
}

/// The middle of three consecutive mattes, per pixel the median of the three (a missing neighbour, at a stretch's
/// ends, counts as the frame itself), written: person-matte's emit.
func emit(_ a: Matte?, _ b: Matte, _ c: Matte?) {
    var o = [UInt8](repeating: 0, count: W * H)
    let pa = a?.px ?? b.px, pc = c?.px ?? b.px
    pa.withUnsafeBufferPointer { A in
        b.px.withUnsafeBufferPointer { B in
            pc.withUnsafeBufferPointer { C in
                for i in 0..<(W * H) {
                    let (x, y, z) = (A[i], B[i], C[i])
                    o[i] = max(min(x, y), min(max(x, y), z))
                }
            }
        }
    }
    gate(&o)
    encIn?.write(Data(o))
    stdout.write("{\"t\":\((b.t * 1000).rounded() / 1000)}\n".data(using: .utf8)!)
    matteFrames += 1
}

decodeThread.start()
segThread.start()
analyseThread.start()
var prev: Matte?
var cur: Matte?
var curStretch = -1
while let a = analysed.take() {
    if let m = a.f.matte {
        if m != curStretch {
            if let c = cur { emit(prev, c, nil) }
            prev = nil
            cur = nil
            curStretch = m
        }
        let mask = checked(a)
        let next = Matte(t: a.f.t, px: mask.map(scaled) ?? [UInt8](repeating: 0, count: W * H))
        if let c = cur { emit(prev, c, next) }
        prev = cur
        cur = next
    }
    if let l = a.mouth, let h = mouthOut {
        var d = try! JSONSerialization.data(withJSONObject: l, options: [.sortedKeys])
        d.append(10)
        h.write(d)
        mouthFrames += 1
    }
}
if let c = cur { emit(prev, c, nil) }
try? encIn?.close()
try? mouthOut?.close()
enc?.waitUntilExit()
if let e = enc, e.terminationStatus != 0 { fail("the matte's encoder (ffmpeg) failed: \(e.terminationStatus)") }

let summary: [String: Any] = [
    "done": matteFrames, "seconds": Date().timeIntervalSince(t0), "vision_seconds": segSeconds + redoSeconds,
    "size": [W, H], "mask": [maskSize.0, maskSize.1], "source": [srcW, srcH],
    "device": deviceUsed, "fallback": fallback, "noisy": noisy, "decode": "avfoundation", "encoder": encoder,
    "mouth": ["done": mouthFrames, "vision_seconds": lmSeconds, "size": [W, H]] as [String: Any],
]
stdout.write(try! JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys]))
stdout.write("\n".data(using: .utf8)!)
