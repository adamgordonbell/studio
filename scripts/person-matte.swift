// Person matte: Apple Vision person segmentation (VNGeneratePersonSegmentationRequest, .accurate) on every frame of a
// recording's stretches, written as a greyscale H.264 video. src/tools/matte.ts runs it and keeps the result as the
// recording's analysis sidecar (.studio/analysis/<picture hash>.person.*); docs/layers.md has the design.
//
//   person-matte <video> --out <matte.mp4> [--width 1920] [--quality accurate|balanced|fast] [--crf 18]
//                [--range a-b]...      a-b in seconds of the file; repeat for several
//
// ffmpeg decodes (as the renderer does: -copyts, every frame, showinfo for each one's own timestamp), scaled to
// --width for Vision, which works at its own size anyway (2016 px on the long side at .accurate). The mask is scaled
// back to that width × height (Vision's mask has its own aspect: the scale is not uniform), lightly smoothed over
// time (per pixel, the median of the frame and its neighbours, within one stretch), and piped to ffmpeg as grey:
// H.264, yuv420p, full range, the matte in luma and neutral chroma, a keyframe every 30 frames for seeking.
//
// The matte's frames are numbered, not timed: frame i of the output is at i / 30 s. Lines on stdout, one per frame
// written, in order:  {"t": ms of the recording}   so frame i of the matte belongs to the i-th line's time.
// The last line is {"done": frames, "seconds": wall, "vision_seconds": time in Vision, "size": [w, h], "mask": [w, h]}.
import Accelerate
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
    case "--range":
        let p = value.split(separator: "-").compactMap { Double($0) }
        guard p.count == 2, p[1] > p[0] else { fail("--range \(value): want a-b seconds") }
        ranges.append((p[0], p[1]))
    default: fail("unknown flag \(flag)")
    }
}
if outPath.isEmpty { fail("--out <matte.mp4> is required") }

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
    let seq = VNSequenceRequestHandler()
    let req = VNGeneratePersonSegmentationRequest()
    req.qualityLevel = quality
    req.outputPixelFormat = kCVPixelFormatType_OneComponent8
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
        visionS += Date().timeIntervalSince(tv)
        let px: [UInt8]
        if let m = req.results?.first?.pixelBuffer { px = scaled(m) } else { px = [UInt8](repeating: 0, count: W * H) }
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
                              "size": [W, H], "mask": [maskSize.0, maskSize.1], "source": [srcW, srcH]]
out.write(try! JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys]))
out.write("\n".data(using: .utf8)!)
