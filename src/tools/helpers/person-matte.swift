// Person matte: Apple Vision person segmentation (VNGeneratePersonSegmentationRequest, .accurate) on every frame of a
// recording's stretches, written as a greyscale H.264 video. src/tools/matte.ts runs it and keeps the result as the
// recording's analysis sidecar (.studio/analysis/<picture hash>.person.*); docs/layers.md has the design.
//
//   person-matte <video> --out <matte.mp4> [--width 1920] [--quality accurate|balanced|fast] [--crf 18]
//                [--compute default|safe] [--range a-b]...      a-b in seconds of the file; repeat for several
//
// ffmpeg decodes (as the renderer does: -copyts, every frame, showinfo for each one's own timestamp), scaled to
// --width for Vision, which works at its own size anyway (2016 px on the long side at .accurate). The mask is scaled
// back to that width × height (Vision's mask has its own aspect: the scale is not uniform), lightly smoothed over
// time (per pixel, the median of the frame and its neighbours, within one stretch), and piped to ffmpeg as grey:
// H.264, yuv420p, full range, the matte in luma and neutral chroma, a keyframe every 30 frames for seeking.
//
// The matte's frames are numbered, not timed: frame i of the output is at i / 30 s. Lines on stdout, one per frame
// written, in order:  {"t": ms of the recording}   so frame i of the matte belongs to the i-th line's time.
// The last line is {"done": frames, "seconds": wall, "vision_seconds": time in Vision, "size": [w, h], "mask": [w, h],
// "device": "default" | the safe device's name, "fallback": true when the default device gave noise and the rest
// was made on the safe one, "noisy": frames that were noise even there}.
//
// Every frame's mask is checked for noise (below) before it is used. --compute safe starts on the safe device.
import Accelerate
import CoreML
import CoreVideo
import Foundation
import Vision

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write("person-matte: \(msg)\n".data(using: .utf8)!)
    exit(2)
}

var args = Array(CommandLine.arguments.dropFirst())
guard let video = args.first, !video.hasPrefix("--") else {
    fail("usage: person-matte <video> --out <matte.mp4> [--width 1920] [--quality accurate] [--range a-b]...")
}
args.removeFirst()
var width = 1920
var outPath = ""
var crf = 18
var quality = VNGeneratePersonSegmentationRequest.QualityLevel.accurate
var ranges: [(Double, Double)] = []
var safe = false
/// the safe device gave noise too: the CPU from then on
var cpuFirst = false
while !args.isEmpty {
    let flag = args.removeFirst()
    guard let value = args.first else { fail("\(flag) wants a value") }
    args.removeFirst()
    switch flag {
    case "--width": width = Int(value) ?? 1920
    case "--out": outPath = value
    case "--crf": crf = Int(value) ?? 18
    case "--quality":
        switch value {
        case "accurate": quality = .accurate
        case "balanced": quality = .balanced
        case "fast": quality = .fast
        default: fail("--quality \(value): accurate, balanced or fast")
        }
    case "--compute": safe = value == "safe"
    case "--range":
        let p = value.split(separator: "-").compactMap { Double($0) }
        guard p.count == 2, p[1] > p[0] else { fail("--range \(value): want a-b seconds") }
        ranges.append((p[0], p[1]))
    default: fail("unknown flag \(flag)")
    }
}
if outPath.isEmpty { fail("--out <matte.mp4> is required") }

// ---- noise check and the safe device (the same in person-matte.swift, person-matte-still.swift, subject-lift.swift;
// src/tools/matte-check.ts has the measure and the calibration) ----
//
// Some GPUs (an AMD Radeon Pro 5500M, after a reboot) make Vision return noise: blocky black and white with no
// shape, or sparse speckle. A mask is averaged down to 384 × 216 and its connected regions of 4 px or more, on and
// off, counted at half coverage and at an eighth: a person and the background are 2 to 9, noise is over 100. Over
// NOISE_REGIONS is noise, and the request is made again on the safe device: a low-power GPU (the Intel UHD 630,
// whose masks match the CPU's and come about 2x faster), else the CPU; when that gives noise too, the CPU. The
// same GPU at .fast returned an empty mask instead: an empty mask from the default device is made again on the
// safe one, and when that finds a person (PERSON_COVER of the frame), the default device was wrong.
let NOISE_REGIONS = 40
let PERSON_COVER = 0.005

/// Connected regions (4-neighbour, 4 px or more, on and off) of a mask cut at `level`, the mask averaged down to
/// 384 × 216 (an area average, as ffmpeg's flags=area in matte-check.ts).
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

/// A mask (OneComponent8, or a 0..1 float mask as subject lift's) measured: its regions cut at half coverage (blocky
/// noise) and at an eighth (sparse speckle that averages to a faint grey), whichever is more; and the share of it at
/// least half covered (0: empty).
func maskCheck(_ pb: CVPixelBuffer) -> (regions: Int, cover: Double) {
    let cw = 384, ch = 216
    let isFloat = CVPixelBufferGetPixelFormatType(pb) == kCVPixelFormatType_OneComponent32Float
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
                let row = base.advanced(by: y * rb)
                if isFloat {
                    let r = row.assumingMemoryBound(to: Float32.self)
                    for x in x0..<x1 { sum += max(0, min(1, r[x])) * 255 }
                } else {
                    let r = row.assumingMemoryBound(to: UInt8.self)
                    for x in x0..<x1 { sum += Float(r[x]) }
                }
            }
            small[ty * cw + tx] = UInt8(sum / Float((y1 - y0) * (x1 - x0)))
        }
    }
    let cover = Double(small.reduce(0) { $0 + ($1 >= 128 ? 1 : 0) }) / Double(cw * ch)
    return (max(regions(small, cw, ch, 128), regions(small, cw, ch, 32)), cover)
}

/// Put `req` on the safe device: a low-power GPU (the Intel UHD 630 on this Mac: masks identical to the CPU's, about
/// 2× faster), else the CPU, else the last device Vision lists; with `cpu`, the CPU first (the last resort, when the
/// low-power GPU gave noise too). Its name.
@discardableResult
func useSafeDevice(_ req: VNRequest, cpu: Bool = false) -> String {
    if #available(macOS 14.0, *), let devs = try? req.supportedComputeStageDevices[.main], !devs.isEmpty {
        let pick: MLComputeDevice?
        let lowPower = devs.first { if case .gpu(let g) = $0 { return g.metalDevice.isLowPower } else { return false } }
        let onCPU = devs.first { if case .cpu = $0 { return true } else { return false } }
        pick = cpu ? (onCPU ?? lowPower) : (lowPower ?? onCPU)
        let d = pick ?? devs.last!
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

/// The video's size, for the scaled height (even, as the scaler and the encoder want).
func probeSize(_ path: String) -> (Int, Int) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    p.arguments = ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                   "-of", "csv=p=0:s=x", path]
    let out = Pipe()
    p.standardOutput = out
    try! p.run()
    p.waitUntilExit()
    let s = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    let wh = s.split(whereSeparator: { $0 == "x" || $0 == "\n" }).compactMap { Int($0) }
    guard wh.count >= 2 else { fail("\(path): no video stream") }
    return (wh[0], wh[1])
}

let (srcW, srcH) = probeSize(video)
let W = min(width, srcW) & ~1
let H = Int((Double(srcH) * Double(W) / Double(srcW) / 2).rounded()) * 2
let frameBytes = W * H * 4

/// Timestamps (ms) showinfo reports, in order, filled by a reader thread.
final class Stamps {
    private var pts: [Double] = []
    private var tb = 0.0
    private let cond = NSCondition()
    private var closed = false
    func read(_ h: FileHandle) {
        var buf = Data()
        while true {
            let d = h.availableData
            if d.isEmpty { break }
            buf.append(d)
            while let nl = buf.firstIndex(of: 10) {
                let line = String(decoding: buf[buf.startIndex..<nl], as: UTF8.self)
                buf.removeSubrange(buf.startIndex...nl)
                guard line.contains("Parsed_showinfo") else {
                    if line.contains("rror") { FileHandle.standardError.write("ffmpeg: \(line)\n".data(using: .utf8)!) }
                    continue
                }
                if let r = line.range(of: "in time_base: ") {
                    let f = line[r.upperBound...].prefix { $0 != "," && $0 != " " }.split(separator: "/")
                    if f.count == 2, let a = Double(f[0]), let b = Double(f[1]) { tb = a / b * 1000 }
                } else if let r = line.range(of: " pts:") {
                    let v = line[r.upperBound...].drop { $0 == " " }.prefix { $0 != " " }
                    cond.lock(); pts.append((Double(v) ?? 0) * tb); cond.signal(); cond.unlock()
                }
            }
        }
        cond.lock(); closed = true; cond.broadcast(); cond.unlock()
    }
    func take() -> Double? {
        cond.lock(); defer { cond.unlock() }
        while pts.isEmpty && !closed { cond.wait() }
        return pts.isEmpty ? nil : pts.removeFirst()
    }
}

func readFull(_ h: FileHandle, _ n: Int) -> Data? {
    var d = Data(capacity: n)
    while d.count < n {
        let chunk = h.readData(ofLength: n - d.count)
        if chunk.isEmpty { return nil }
        d.append(chunk)
    }
    return d
}

// The encoder: grey frames in, H.264 out. Full range, so luma 0..255 is the matte's 0..1 exactly.
let enc = Process()
enc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
enc.arguments = ["ffmpeg", "-hide_banner", "-nostats", "-loglevel", "error", "-y",
                 "-f", "rawvideo", "-pix_fmt", "gray", "-s", "\(W)x\(H)", "-framerate", "30", "-i", "-",
                 "-vf", "scale=in_range=full:out_range=full,format=yuv420p",
                 "-c:v", "libx264", "-preset", "medium", "-crf", "\(crf)", "-g", "30",
                 "-color_range", "pc", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
                 "-movflags", "+faststart", outPath]
let encIn = Pipe()
enc.standardInput = encIn
enc.standardOutput = FileHandle.nullDevice
try! enc.run()

let t0 = Date()
var visionS = 0.0
var frames = 0
var maskSize = (0, 0)
var device = "default"
var fallback = false
var noisy = 0
var emptyChecks = 0
let out = FileHandle.standardOutput

/// One frame's matte at W × H, and its time.
struct Matte { var t: Double; var px: [UInt8] }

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

/// Write the middle of three consecutive mattes, smoothed: per pixel, the median of the three. A pixel that flickers
/// for one frame takes its neighbours' value, and an edge that moves steadily stays where this frame has it (an
/// average would leave a stepped double edge on a moving camera). A missing neighbour (the stretch's first or last
/// frame) counts as the frame itself.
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
    encIn.fileHandleForWriting.write(Data(o))
    out.write("{\"t\":\((b.t * 1000).rounded() / 1000)}\n".data(using: .utf8)!)
    frames += 1
}

func run(_ from: Double?, _ to: Double?) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    var a = ["ffmpeg", "-hide_banner", "-nostats", "-nostdin", "-loglevel", "info"]
    if let f = from, f > 0 { a += ["-ss", String(format: "%.6f", f)] }
    a += ["-copyts", "-i", video, "-map", "0:v:0", "-an", "-sn", "-fps_mode", "passthrough"]
    if let t = to { a += ["-to", String(format: "%.6f", t)] }
    a += ["-vf", "showinfo=checksum=0,scale=\(W):\(H):flags=area", "-f", "rawvideo", "-pix_fmt", "bgra", "-"]
    p.arguments = a
    let so = Pipe(), se = Pipe()
    p.standardOutput = so
    p.standardError = se
    p.standardInput = FileHandle.nullDevice
    try! p.run()
    let stamps = Stamps()
    let reader = Thread { stamps.read(se.fileHandleForReading) }
    reader.start()

    // one request and one sequence handler per stretch: Vision keeps state between a video's frames
    func request() -> VNGeneratePersonSegmentationRequest {
        let r = VNGeneratePersonSegmentationRequest()
        r.qualityLevel = quality
        r.outputPixelFormat = kCVPixelFormatType_OneComponent8
        if safe { device = useSafeDevice(r, cpu: cpuFirst) }
        return r
    }
    var seq = VNSequenceRequestHandler()
    var req = request()
    var prev: Matte?
    var cur: Matte?
    while let data = readFull(so.fileHandleForReading, frameBytes) {
        guard let t = stamps.take() else { break }
        if let f = from, t < f * 1000 - 1 { continue } // -ss lands on the keyframe before; -copyts keeps the times
        var pb: CVPixelBuffer?
        data.withUnsafeBytes { raw in
            var tmp: CVPixelBuffer?
            CVPixelBufferCreate(nil, W, H, kCVPixelFormatType_32BGRA, nil, &tmp)
            guard let b = tmp else { return }
            CVPixelBufferLockBaseAddress(b, [])
            let dst = CVPixelBufferGetBaseAddress(b)!
            let bpr = CVPixelBufferGetBytesPerRow(b)
            for y in 0..<H { memcpy(dst + y * bpr, raw.baseAddress! + y * W * 4, W * 4) }
            CVPixelBufferUnlockBaseAddress(b, [])
            pb = b
        }
        guard let buffer = pb else { fail("could not make a pixel buffer") }
        let tv = Date()
        do { try seq.perform([req], on: buffer) } catch { fail("Vision: \(error)") }
        var mask = req.results?.first?.pixelBuffer
        let check = mask.map(maskCheck) ?? (regions: 1, cover: 0)
        var wrong = check.regions > NOISE_REGIONS
        if !safe && !wrong && check.cover == 0 && emptyChecks < 3 {
            // empty: the safe device on this one frame says whether there is a person to find (the first few only;
            // after that, empty frames the two agree on show the default device is sound)
            emptyChecks += 1
            let other = VNGeneratePersonSegmentationRequest()
            other.qualityLevel = quality
            other.outputPixelFormat = kCVPixelFormatType_OneComponent8
            useSafeDevice(other)
            try? VNImageRequestHandler(cvPixelBuffer: buffer, options: [:]).perform([other])
            if let m = other.results?.first?.pixelBuffer, maskCheck(m).cover >= PERSON_COVER { wrong = true }
        }
        if wrong && !safe {
            // the default device was wrong: this frame and the rest of the run on the safe one
            safe = true
            fallback = true
            seq = VNSequenceRequestHandler()
            req = request()
            do { try seq.perform([req], on: buffer) } catch { fail("Vision: \(error)") }
            mask = req.results?.first?.pixelBuffer
        }
        if wrong && device != "cpu", let m = mask, maskCheck(m).regions > NOISE_REGIONS {
            // the low-power GPU gave noise too: the CPU, the last resort, for this frame and the rest of the run
            cpuFirst = true
            seq = VNSequenceRequestHandler()
            req = request()
            do { try seq.perform([req], on: buffer) } catch { fail("Vision: \(error)") }
            mask = req.results?.first?.pixelBuffer
        }
        if wrong, let m = mask, maskCheck(m).regions > NOISE_REGIONS { noisy += 1 }
        visionS += Date().timeIntervalSince(tv)
        let px: [UInt8]
        if let m = mask { px = scaled(m) } else { px = [UInt8](repeating: 0, count: W * H) }
        let next = Matte(t: t, px: px)
        if let c = cur { emit(prev, c, next) }
        prev = cur
        cur = next
    }
    if let c = cur { emit(prev, c, nil) }
    p.waitUntilExit()
}

if ranges.isEmpty {
    run(nil, nil)
} else {
    for (a, b) in ranges { run(a, b) }
}
try? encIn.fileHandleForWriting.close()
enc.waitUntilExit()
if enc.terminationStatus != 0 { fail("the matte's encoder (ffmpeg) failed: \(enc.terminationStatus)") }
let summary: [String: Any] = ["done": frames, "seconds": Date().timeIntervalSince(t0), "vision_seconds": visionS,
                              "size": [W, H], "mask": [maskSize.0, maskSize.1], "source": [srcW, srcH],
                              "device": device, "fallback": fallback, "noisy": noisy]
out.write(try! JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys]))
out.write("\n".data(using: .utf8)!)
