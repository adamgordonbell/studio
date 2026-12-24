// Depth video: Depth Anything V2 Small (Apple's Core ML build, F16) on every frame of a recording's stretches,
// written as a grey H.264 video, white near. src/tools/depth-video.ts runs it and keeps the result in the
// recording's analysis store beside the person matte (docs/layers.md § Depth video); the still mode is a photo card's
// depth=map on Apple silicon (docs/photo-cards.md).
//
//   depth-video <video> --model <x.mlmodelc> --out <depth.mp4> [--width 924] [--range a-b]... [--sample a-b]...
//               [--stretch lo,hi] [--crf 18] [--units gpu|all|ane|cpu]     a-b in seconds of the file
//   depth-video --still <image> --model <x.mlmodelc> --out <depth.png> [--units gpu]
//   depth-video --compile <x.mlpackage> --out <x.mlmodelc>                  compile the model once, for the cache
//
// The video: AVAssetReader decodes (VideoToolbox), VTPixelTransferSession scales each frame to the model's input
// (518 × 392, whatever the source's aspect), the model runs on the GPU, and its output (inverse depth, larger near)
// is stretched to 0..255 by ONE pair of values for the whole recording: its 1st and 99th percentile over frames
// sampled evenly across the --sample stretches (the store's whole cut; --range when none), each the keyframe nearest
// its instant (one frame to decode; a seek decodes the whole GOP before it, and a camera's GOP can be 8 s), or --stretch when the
// caller already has them (a later piece of the same recording). A per-frame stretch pumps the brightness frame to
// frame. Then a motion-gated running average: where the model's input luma moved less than GATE (of 255) since the
// last frame the depth is 0.3 new and 0.7 the running value, elsewhere the new value as it is; it restarts at each
// stretch. The result is scaled to --width × the source's aspect and piped to ffmpeg as the matte is: H.264,
// yuv420p, full range, depth in luma, a keyframe every 30 frames.
//
// As person-matte.swift: the output's frames are numbered, not timed (frame i at i / 30 s). Lines on stdout, one per
// frame written, in order:  {"t": ms of the recording}   then a last line {"done": frames, "seconds": wall,
// "predict_seconds", "measure_seconds", "size": [w, h], "model": [w, h], "source": [w, h], "stretch": [lo, hi]}.
//
// The still: the image drawn into the model's input, the output stretched by its own 1st..99th percentile, and
// scaled to the image's size: a grey PNG, white near (what src/tools/helpers/depth-map writes with the Base model on the CPU).
import Accelerate
import AVFoundation
import CoreML
import CoreVideo
import Foundation
import ImageIO
import UniformTypeIdentifiers
import VideoToolbox

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write("depth-video: \(msg)\n".data(using: .utf8)!)
    exit(2)
}

func now() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }

/// Running-average weight of the new frame where the picture is still, and the luma step (of 255) under which a
/// pixel counts as still.
let EMA_ALPHA: Float = 0.3
let GATE: Float = 3
/// Frames sampled to measure the recording's stretch, at most.
let SAMPLES = 48

var args = Array(CommandLine.arguments.dropFirst())
var video = ""
var stillPath = ""
var compilePath = ""
var modelPath = ""
var outPath = ""
var width = 924
var crf = 18
var units = "gpu"
var ranges: [(Double, Double)] = []
var samples: [(Double, Double)] = []
var stretch: (Float, Float)?

func parseRange(_ v: String) -> (Double, Double) {
    let p = v.split(separator: "-").compactMap { Double($0) }
    guard p.count == 2, p[1] > p[0] else { fail("range \(v): want a-b seconds") }
    return (p[0], p[1])
}

while !args.isEmpty {
    let a = args.removeFirst()
    if !a.hasPrefix("--") {
        video = a
        continue
    }
    guard let value = args.first else { fail("\(a) wants a value") }
    args.removeFirst()
    switch a {
    case "--still": stillPath = value
    case "--compile": compilePath = value
    case "--model": modelPath = value
    case "--out": outPath = value
    case "--width": width = Int(value) ?? 924
    case "--crf": crf = Int(value) ?? 18
    case "--units": units = value
    case "--range": ranges.append(parseRange(value))
    case "--sample": samples.append(parseRange(value))
    case "--stretch":
        let p = value.split(separator: ",").compactMap { Float($0) }
        guard p.count == 2, p[1] > p[0] else { fail("--stretch \(value): want lo,hi") }
        stretch = (p[0], p[1])
    default: fail("unknown flag \(a)")
    }
}
if outPath.isEmpty { fail("--out is required") }

// ---- compile mode: .mlpackage → .mlmodelc, once (src/tools/depth-video.ts keeps it in ~/.cache/studio/models)
if !compilePath.isEmpty {
    do {
        let tmp = try MLModel.compileModel(at: URL(fileURLWithPath: compilePath))
        let dst = URL(fileURLWithPath: outPath)
        try? FileManager.default.removeItem(at: dst)
        try FileManager.default.moveItem(at: tmp, to: dst)
    } catch { fail("compile \(compilePath): \(error)") }
    exit(0)
}

// ---- the model
if modelPath.isEmpty { fail("--model <x.mlmodelc> is required") }
let config = MLModelConfiguration()
guard let cu = ["all": MLComputeUnits.all, "ane": .cpuAndNeuralEngine, "gpu": .cpuAndGPU, "cpu": .cpuOnly][units] else {
    fail("--units \(units): gpu, all, ane or cpu")
}
config.computeUnits = cu
let model: MLModel
do { model = try MLModel(contentsOf: URL(fileURLWithPath: modelPath), configuration: config) } catch {
    fail("load \(modelPath): \(error)")
}
guard let (inName, inDesc) = model.modelDescription.inputDescriptionsByName.first, let ic = inDesc.imageConstraint
else { fail("the model wants one image input") }
guard let outName = model.modelDescription.outputDescriptionsByName.keys.first else { fail("the model has no output") }
let MW = ic.pixelsWide, MH = ic.pixelsHigh
let inFmt = ic.pixelFormatType

func makeBuffer(_ w: Int, _ h: Int, _ fmt: OSType) -> CVPixelBuffer {
    var pb: CVPixelBuffer?
    let attrs: [String: Any] = [kCVPixelBufferIOSurfacePropertiesKey as String: [:]]
    CVPixelBufferCreate(nil, w, h, fmt, attrs as CFDictionary, &pb)
    guard let b = pb else { fail("could not make a \(w)x\(h) pixel buffer") }
    return b
}

/// The model's output for one input, as floats at its own size (larger is nearer).
func predict(_ input: CVPixelBuffer) -> (Int, Int, [Float]) {
    let res: MLFeatureProvider
    do {
        res = try model.prediction(from: MLDictionaryFeatureProvider(dictionary: [inName: MLFeatureValue(pixelBuffer: input)]))
    } catch { fail("predict: \(error)") }
    guard let v = res.featureValue(for: outName) else { fail("no output \(outName)") }
    if let pb = v.imageBufferValue {
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb), bpr = CVPixelBufferGetBytesPerRow(pb)
        let base = CVPixelBufferGetBaseAddress(pb)!
        let fmt = CVPixelBufferGetPixelFormatType(pb)
        var out = [Float](repeating: 0, count: w * h)
        for y in 0..<h {
            let row = base + y * bpr
            if fmt == kCVPixelFormatType_OneComponent16Half {
                let r = row.assumingMemoryBound(to: Float16.self)
                for x in 0..<w { out[y * w + x] = Float(r[x]) }
            } else if fmt == kCVPixelFormatType_OneComponent32Float {
                let r = row.assumingMemoryBound(to: Float.self)
                for x in 0..<w { out[y * w + x] = r[x] }
            } else { fail("unhandled output pixel format \(fmt)") }
        }
        return (w, h, out)
    }
    guard let a = v.multiArrayValue else { fail("unhandled output type") }
    let shape = a.shape.map { $0.intValue }
    let h = shape[shape.count - 2], w = shape[shape.count - 1]
    var out = [Float](repeating: 0, count: w * h)
    for k in 0..<(w * h) { out[k] = a[k].floatValue }
    return (w, h, out)
}

/// The 1st and 99th percentile of `v`.
func percentiles(_ v: [Float]) -> (Float, Float) {
    let s = v.sorted()
    return (s[Int(Double(s.count - 1) * 0.01)], s[Int(Double(s.count - 1) * 0.99)])
}

/// (v − lo) / span, clipped to 0..1, × 255.
func stretched(_ d: [Float], _ lo: Float, _ span: Float) -> [Float] {
    var out = [Float](repeating: 0, count: d.count)
    var a = 255 / span, b = -lo * 255 / span, zero: Float = 0, top: Float = 255
    vDSP_vsmsa(d, 1, &a, &b, &out, 1, vDSP_Length(d.count))
    vDSP_vclip(out, 1, &zero, &top, &out, 1, vDSP_Length(d.count))
    return out
}

/// Floats (0..255) at w × h to bytes at W × H (vImage's high-quality scale).
func toBytes(_ d: [Float], _ w: Int, _ h: Int, _ W: Int, _ H: Int) -> [UInt8] {
    var small = [UInt8](repeating: 0, count: w * h)
    vDSP_vfixru8(d, 1, &small, 1, vDSP_Length(w * h))
    if w == W && h == H { return small }
    var out = [UInt8](repeating: 0, count: W * H)
    small.withUnsafeMutableBytes { s in
        out.withUnsafeMutableBytes { o in
            var src = vImage_Buffer(data: s.baseAddress!, height: vImagePixelCount(h), width: vImagePixelCount(w), rowBytes: w)
            var dst = vImage_Buffer(data: o.baseAddress!, height: vImagePixelCount(H), width: vImagePixelCount(W), rowBytes: W)
            _ = vImageScale_Planar8(&src, &dst, nil, vImage_Flags(kvImageHighQualityResampling))
        }
    }
    return out
}

/// An image drawn into a BGRA buffer at the buffer's size (stretched, as the model's input is for any aspect).
func draw(_ img: CGImage, into pb: CVPixelBuffer) {
    CVPixelBufferLockBaseAddress(pb, [])
    defer { CVPixelBufferUnlockBaseAddress(pb, []) }
    let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb)
    guard let ctx = CGContext(data: CVPixelBufferGetBaseAddress(pb), width: w, height: h, bitsPerComponent: 8,
                              bytesPerRow: CVPixelBufferGetBytesPerRow(pb), space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
    else { fail("could not draw into the model's input") }
    ctx.interpolationQuality = .high
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
}

// ---- still mode: one image → a grey PNG at its size
if !stillPath.isEmpty {
    let t0 = now()
    guard let srcImg = CGImageSourceCreateWithURL(URL(fileURLWithPath: stillPath) as CFURL, nil),
          let img = CGImageSourceCreateImageAtIndex(srcImg, 0, nil) else { fail("cannot read \(stillPath)") }
    let input = makeBuffer(MW, MH, inFmt)
    draw(img, into: input)
    let (w, h, d) = predict(input)
    let (lo, hi) = percentiles(d)
    let r = max(hi - lo, 1e-6)
    let px = toBytes(stretched(d, lo, r), w, h, img.width, img.height)
    let provider = CGDataProvider(data: Data(px) as CFData)!
    let grey = CGImage(width: img.width, height: img.height, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: img.width,
                       space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue),
                       provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
    guard let dst = CGImageDestinationCreateWithURL(URL(fileURLWithPath: outPath) as CFURL, UTType.png.identifier as CFString, 1, nil)
    else { fail("cannot write \(outPath)") }
    CGImageDestinationAddImage(dst, grey, nil)
    if !CGImageDestinationFinalize(dst) { fail("cannot write \(outPath)") }
    FileHandle.standardError.write(String(format: "depth-video: %dx%d in %.2fs\n", w, h, now() - t0).data(using: .utf8)!)
    exit(0)
}

// ---- video mode
if video.isEmpty { fail("usage: depth-video <video> --model <x.mlmodelc> --out <depth.mp4> [--range a-b]...") }
let asset = AVURLAsset(url: URL(fileURLWithPath: video))
guard let track = asset.tracks(withMediaType: .video).first else { fail("\(video): no video stream") }
let srcW = Int(track.naturalSize.width.rounded()), srcH = Int(track.naturalSize.height.rounded())
let duration = CMTimeGetSeconds(asset.duration)
let W = min(width, srcW) & ~1
let H = Int((Double(srcH) * Double(W) / Double(srcW) / 2).rounded()) * 2

var xfer: VTPixelTransferSession?
VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &xfer)
guard let transfer = xfer else { fail("no pixel transfer session") }
let scaled = makeBuffer(MW, MH, inFmt)

/// A reader over [a, b] s of the file: hardware-decoded frames, each with its time (ms).
func reader(_ a: Double, _ b: Double) -> (AVAssetReader, AVAssetReaderTrackOutput) {
    let r: AVAssetReader
    do { r = try AVAssetReader(asset: asset) } catch { fail("read \(video): \(error)") }
    let o = AVAssetReaderTrackOutput(track: track, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        kCVPixelBufferIOSurfacePropertiesKey as String: [:],
    ])
    o.alwaysCopiesSampleData = false
    r.add(o)
    r.timeRange = CMTimeRange(start: CMTime(seconds: a, preferredTimescale: 600_000),
                              end: CMTime(seconds: min(b, duration + 1), preferredTimescale: 600_000))
    if !r.startReading() { fail("read \(video): \(r.error.map { "\($0)" } ?? "?")") }
    return (r, o)
}

/// The next frame of `o` scaled into the model's input, and its time (ms), or nil at the end.
func next(_ o: AVAssetReaderTrackOutput) -> Double? {
    guard let sb = o.copyNextSampleBuffer() else { return nil }
    guard let src = CMSampleBufferGetImageBuffer(sb) else { return next(o) }
    VTPixelTransferSessionTransferImage(transfer, from: src, to: scaled)
    return CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sb)) * 1000
}

/// The scaled input's luma (0..255), for the motion gate.
func luma() -> [Float] {
    CVPixelBufferLockBaseAddress(scaled, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(scaled, .readOnly) }
    let base = CVPixelBufferGetBaseAddress(scaled)!, bpr = CVPixelBufferGetBytesPerRow(scaled)
    var out = [Float](repeating: 0, count: MW * MH)
    for y in 0..<MH {
        let row = (base + y * bpr).assumingMemoryBound(to: UInt8.self)
        for x in 0..<MW {
            let b = Float(row[x * 4]), g = Float(row[x * 4 + 1]), r = Float(row[x * 4 + 2])
            out[y * MW + x] = 0.299 * r + 0.587 * g + 0.114 * b
        }
    }
    return out
}

let todo = ranges.isEmpty ? [(0.0, duration)] : ranges
let t0 = now()

// ---- the recording's stretch: measured on frames sampled evenly over the --sample stretches, unless given
var measureS = 0.0
let (lo, hi): (Float, Float) = stretch ?? {
    let over = samples.isEmpty ? todo : samples
    let total = over.reduce(0) { $0 + ($1.1 - $1.0) }
    let n = max(1, min(SAMPLES, Int(total)))
    var vals: [Float] = []
    var seen = Set<CMTimeValue>()
    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = false
    gen.maximumSize = CGSize(width: MW * 2, height: MH * 2)
    for k in 0..<n {
        // the k-th of n evenly spaced instants along the stretches laid end to end
        var at = (Double(k) + 0.5) / Double(n) * total
        var t = over[0].0
        for (a, b) in over {
            if at <= b - a { t = a + at; break }
            at -= b - a
        }
        // the keyframe nearest: one frame to decode, where a seek to the instant decodes the GOP up to it
        gen.requestedTimeToleranceBefore = .positiveInfinity
        gen.requestedTimeToleranceAfter = .positiveInfinity
        var actual = CMTime.zero
        guard let img = try? gen.copyCGImage(at: CMTime(seconds: t, preferredTimescale: 600), actualTime: &actual),
              seen.insert(actual.value).inserted else { continue }
        draw(img, into: scaled)
        let (_, _, d) = predict(scaled)
        vals.append(contentsOf: stride(from: 0, to: d.count, by: 3).map { d[$0] })
    }
    if vals.isEmpty { fail("\(video): no frames to measure") }
    measureS = now() - t0
    return percentiles(vals)
}()
let span = max(hi - lo, 1e-6)

// ---- the encoder: grey frames in, H.264 out, full range (as person-matte.swift)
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
do { try enc.run() } catch { fail("ffmpeg: \(error)") }

let out = FileHandle.standardOutput
var frames = 0
var predictS = 0.0
var modelSize = (0, 0)
for (a, b) in todo {
    let (r, o) = reader(a, b)
    var ema: [Float]?
    var prevLuma: [Float]?
    while let t = next(o) {
        if t < a * 1000 - 1 { continue }
        if t >= b * 1000 { break }
        let tp = now()
        let (w, h, d) = predict(scaled)
        predictS += now() - tp
        modelSize = (w, h)
        var g = stretched(d, lo, span)
        let y = luma()
        if var e = ema, let py = prevLuma, w == MW, h == MH {
            for k in 0..<g.count {
                let alpha: Float = abs(y[k] - py[k]) < GATE ? EMA_ALPHA : 1
                e[k] = alpha * g[k] + (1 - alpha) * e[k]
            }
            g = e
        }
        ema = g
        prevLuma = y
        encIn.fileHandleForWriting.write(Data(toBytes(g, w, h, W, H)))
        out.write("{\"t\":\((t * 1000).rounded() / 1000)}\n".data(using: .utf8)!)
        frames += 1
    }
    r.cancelReading()
}
try? encIn.fileHandleForWriting.close()
enc.waitUntilExit()
if enc.terminationStatus != 0 { fail("the depth video's encoder (ffmpeg) failed: \(enc.terminationStatus)") }
let summary: [String: Any] = ["done": frames, "seconds": now() - t0, "predict_seconds": predictS, "measure_seconds": measureS,
                              "size": [W, H], "model": [modelSize.0, modelSize.1], "source": [srcW, srcH],
                              "stretch": [Double(lo), Double(hi)]]
out.write(try! JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys]))
out.write("\n".data(using: .utf8)!)
