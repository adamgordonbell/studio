// Mouth track: Apple Vision face landmarks (VNDetectFaceLandmarksRequest) on every frame of a recording, the inner
// and outer lip contours as JSON lines. src/tools/mouth.ts runs it, smooths the track over time and keeps it as the
// recording's analysis sidecar (.studio/analysis/<picture hash>.mouth.json); the teeth effect reads that.
//
//   mouth-track <video> [--width 960] [--range a-b]...      a-b in seconds of the file; repeat for several
//
// ffmpeg decodes (as the renderer does: -copyts, every frame, showinfo for each one's own timestamp), scaled to
// --width for Vision, which works on a downscaled copy anyway. Lines on stdout, one per frame:
//   {"t": ms, "conf": 0..1, "face": [x, y, w, h], "inner": [x, y, x, y, …], "outer": […]}
// in fractions of the frame, origin top-left, y down; a frame with no face has no face, inner or outer.
// The last line is {"done": frames, "seconds": wall, "vision_seconds": time in Vision}.
//
// The face found on one frame is handed to the next as its starting point (inputFaceObservations), so Vision does
// not search the whole frame again; it searches afresh every 15 frames and whenever it loses the face.
import CoreVideo
import Foundation
import Vision

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write("mouth-track: \(msg)\n".data(using: .utf8)!)
    exit(2)
}

var args = Array(CommandLine.arguments.dropFirst())
guard let video = args.first, !video.hasPrefix("--") else {
    fail("usage: mouth-track <video> [--width 960] [--range a-b]...")
}
args.removeFirst()
var width = 960
var ranges: [(Double, Double)] = []
while !args.isEmpty {
    let flag = args.removeFirst()
    guard let value = args.first else { fail("\(flag) wants a value") }
    args.removeFirst()
    switch flag {
    case "--width": width = Int(value) ?? 960
    case "--range":
        let p = value.split(separator: "-").compactMap { Double($0) }
        guard p.count == 2, p[1] > p[0] else { fail("--range \(value): want a-b seconds") }
        ranges.append((p[0], p[1]))
    default: fail("unknown flag \(flag)")
    }
}

/// The video's size, for the scaled height (even, as the scaler wants).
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
let W = min(width, srcW)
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

func r4(_ v: Double) -> Double { v.isFinite ? (v * 10000).rounded() / 10000 : 0 }

func points(_ r: VNFaceLandmarkRegion2D?) -> [Double] {
    // normalised to the image, origin bottom-left: flip to top-left
    guard let r = r else { return [] }
    let size = CGSize(width: 1, height: 1)
    return r.pointsInImage(imageSize: size).flatMap { [r4(Double($0.x)), r4(1 - Double($0.y))] }
}

let t0 = Date()
var visionS = 0.0
var frames = 0
let out = FileHandle.standardOutput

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

    var last: VNFaceObservation?
    var sinceSearch = 0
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
        let req = VNDetectFaceLandmarksRequest()
        if let l = last, sinceSearch < 15 {
            req.inputFaceObservations = [VNFaceObservation(boundingBox: l.boundingBox)]
            sinceSearch += 1
        } else {
            sinceSearch = 0
        }
        let handler = VNImageRequestHandler(cvPixelBuffer: buffer, options: [:])
        let tv = Date()
        try? handler.perform([req])
        visionS += Date().timeIntervalSince(tv)
        // the biggest face is the speaker's
        let face = (req.results ?? []).max { $0.boundingBox.width < $1.boundingBox.width }
        var line: [String: Any] = ["t": (t * 1000).rounded() / 1000]
        if let f = face, let lm = f.landmarks, lm.innerLips != nil {
            let b = f.boundingBox
            line["conf"] = r4(Double(f.confidence))
            line["face"] = [r4(b.minX), r4(1 - b.maxY), r4(b.width), r4(b.height)]
            line["inner"] = points(lm.innerLips)
            line["outer"] = points(lm.outerLips)
            last = f
        } else {
            last = nil
            sinceSearch = 0
        }
        out.write(try! JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]))
        out.write("\n".data(using: .utf8)!)
        frames += 1
    }
    p.waitUntilExit()
}

if ranges.isEmpty {
    run(nil, nil)
} else {
    for (a, b) in ranges { run(a, b) }
}
let summary: [String: Any] = ["done": frames, "seconds": Date().timeIntervalSince(t0), "vision_seconds": visionS,
                              "size": [W, H], "source": [srcW, srcH]]
out.write(try! JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys]))
out.write("\n".data(using: .utf8)!)
