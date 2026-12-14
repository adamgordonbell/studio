// A still image's subject, lifted out of its background: Apple Vision's subject lift
// (VNGenerateForegroundInstanceMaskRequest, macOS 14), for an image collage's look=cutout (docs/image-collage.md).
// src/tools/subject-lift.ts runs it and keeps the result under <analysis>/<image hash>.lift.png.
//
//   subject-lift <image> --out <cutout.png> [--pick largest|all] [--compute default|safe]
//
// --pick largest (the default): the one foreground instance that covers the most of the image (the runner nearest
// the camera, not the ones behind); all: every instance. The PNG is the image with the mask as its alpha (Vision's
// soft edge, scaled to the image), cut to the subject's box plus a 2% margin. stdout is one JSON line:
//   {"size": [w, h], "box": [x, y, w, h] | null, "instances": n, "cut": ["bottom", …], "foot": f, "seconds": s,
//    "device": "default" | the safe device, "fallback": bool, "noisy": bool}
// where f is the subject's lowest row as a share of the cut-out's height (the 2% margin is under it)
// with the box in the image's pixels, y down; box null (and no file) when Vision found no subject.
//
// The mask is choked a little (coverage below 0.25 dropped, the rest stretched), so the background's colour in the
// soft edge does not show as a fringe; and where the photo itself cuts the subject off (a runner cropped at the
// waist), the cut-out fades out over the last 15% of its box toward that edge instead of stopping on a line.
//
// A lift that is noise (over NOISE_REGIONS instances, or a mask of noise: below) is made again on the safe device
// ("fallback"); "noisy" when it is noise there too.
import Accelerate
import CoreGraphics
import CoreML
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write("subject-lift: \(msg)\n".data(using: .utf8)!)
    exit(2)
}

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

var args = Array(CommandLine.arguments.dropFirst())
guard let input = args.first, !input.hasPrefix("--") else { fail("usage: subject-lift <image> --out <cutout.png>") }
args.removeFirst()
var outPath = ""
var pick = "largest"
var safe = false
while !args.isEmpty {
    let flag = args.removeFirst()
    guard let value = args.first else { fail("\(flag) wants a value") }
    args.removeFirst()
    switch flag {
    case "--out": outPath = value
    case "--pick": pick = value
    case "--compute": safe = value == "safe"
    default: fail("unknown flag \(flag)")
    }
}
if outPath.isEmpty { fail("--out <cutout.png> is required") }
guard #available(macOS 14.0, *) else { fail("it needs macOS 14 (Vision's subject lift)") }

let started = Date()
guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: input) as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
else { fail("\(input): not an image") }
let W = image.width
let H = image.height

var device = "default"
var fallback = false
var noisy = false

/// Vision's subject lift of the image: whether it is noise, and whether it found nothing.
func analyse() -> (VNImageRequestHandler, VNGenerateForegroundInstanceMaskRequest, noise: Bool, empty: Bool) {
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    let lift = VNGenerateForegroundInstanceMaskRequest()
    if safe { device = useSafeDevice(lift) }
    do { try handler.perform([lift]) } catch { fail("Vision: \(error)") }
    guard let obs = lift.results?.first, !obs.allInstances.isEmpty else { return (handler, lift, false, true) }
    if obs.allInstances.count > NOISE_REGIONS { return (handler, lift, true, false) }
    guard let all = try? obs.generateScaledMaskForImage(forInstances: obs.allInstances, from: handler) else {
        return (handler, lift, false, true)
    }
    let check = maskCheck(all)
    return (handler, lift, check.regions > NOISE_REGIONS, check.cover == 0)
}

var (handler, lift, bad, empty) = analyse()
if (bad || empty) && !safe {
    // noise, or nothing: the safe device. Kept when the first was noise or the safe one finds a subject.
    safe = true
    let again = analyse()
    if bad || !again.empty {
        fallback = true
        (handler, lift, noisy) = (again.0, again.1, again.noise)
    } else {
        device = "default"
    }
} else if bad {
    noisy = true
}

/// the edges of the photo that cut the subject off ("bottom", "left", "right"), once known
var cutEdges: [String] = []
/// the subject's lowest row, as a share of the cut-out's height, once known
var footShare = 1.0

func emit(_ box: Any, _ n: Int) {
    let result: [String: Any] = [
        "size": [W, H], "box": box, "instances": n, "cut": cutEdges, "foot": footShare,
        "device": device, "fallback": fallback, "noisy": noisy,
        "seconds": (Date().timeIntervalSince(started) * 1000).rounded() / 1000,
    ]
    let json = try! JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    print(String(data: json, encoding: .utf8)!)
}

guard let obs = lift.results?.first, !obs.allInstances.isEmpty else {
    emit(NSNull(), 0)
    exit(0)
}

/// coverage 0..1 at the image's size for these instances
func mask(_ which: IndexSet) -> [Float] {
    guard let buf = try? obs.generateScaledMaskForImage(forInstances: which, from: handler) else {
        fail("Vision returned no mask")
    }
    CVPixelBufferLockBaseAddress(buf, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(buf, .readOnly) }
    let mw = CVPixelBufferGetWidth(buf), mh = CVPixelBufferGetHeight(buf)
    let rb = CVPixelBufferGetBytesPerRow(buf)
    let base = CVPixelBufferGetBaseAddress(buf)!
    var out = [Float](repeating: 0, count: W * H)
    for y in 0..<min(H, mh) {
        let row = base.advanced(by: y * rb).assumingMemoryBound(to: Float32.self)
        for x in 0..<min(W, mw) { out[y * W + x] = max(0, min(1, row[x])) }
    }
    return out
}

var m: [Float]
if pick == "all" || obs.allInstances.count == 1 {
    m = mask(obs.allInstances)
} else {
    var best: [Float] = []
    var bestSum: Float = -1
    for i in obs.allInstances {
        let one = mask(IndexSet(integer: i))
        let s = one.reduce(0, +)
        if s > bestSum { (best, bestSum) = (one, s) }
    }
    m = best
}

// the choke: no fringe of the old background in the soft edge
for i in 0..<m.count { m[i] = max(0, min(1, (m[i] - 0.25) / 0.65)) }

// the subject's box: pixels at least half covered, plus a 2% margin
var x0 = W, y0 = H, x1 = -1, y1 = -1
for y in 0..<H {
    for x in 0..<W where m[y * W + x] >= 0.5 {
        if x < x0 { x0 = x }
        if x > x1 { x1 = x }
        if y < y0 { y0 = y }
        if y > y1 { y1 = y }
    }
}
if x1 < x0 {
    emit(NSNull(), obs.allInstances.count)
    exit(0)
}
let pad = Int(0.02 * Double(max(W, H)))
let footY = y1
x0 = max(0, x0 - pad); y0 = max(0, y0 - pad); x1 = min(W - 1, x1 + pad); y1 = min(H - 1, y1 + pad)
let bw = x1 - x0 + 1, bh = y1 - y0 + 1
// where the subject ends, as a share of the cut-out's height from its top (the margin is under it)
footShare = (Double(footY - y0 + 1) / Double(bh) * 1000).rounded() / 1000

// a subject the photo cuts off fades out toward that edge (bottom, left, right; a head cut at the top is rare)
let edge = 3
var cutB = false, cutL = false, cutR = false
for x in 0..<W where m[(H - 1 - edge) * W + x] >= 0.5 { cutB = true; break }
for y in 0..<H where m[y * W + edge] >= 0.5 { cutL = true; break }
for y in 0..<H where m[y * W + W - 1 - edge] >= 0.5 { cutR = true; break }
if cutB { cutEdges.append("bottom") }
if cutL { cutEdges.append("left") }
if cutR { cutEdges.append("right") }
let fade = 0.15
func ramp(_ d: Double, _ span: Double) -> Float { Float(max(0, min(1, d / span))) }
for y in y0...y1 {
    for x in x0...x1 {
        var k: Float = 1
        if cutB { k *= ramp(Double(y1 - y), fade * Double(bh)) }
        if cutL { k *= ramp(Double(x - x0), fade * Double(bw)) }
        if cutR { k *= ramp(Double(x1 - x), fade * Double(bw)) }
        m[y * W + x] *= k
    }
}

// the image's pixels, RGBA premultiplied, then multiplied by the mask
var rgba = [UInt8](repeating: 0, count: W * H * 4)
let rgb = CGColorSpace(name: CGColorSpace.sRGB)!
rgba.withUnsafeMutableBytes { raw in
    let ctx = CGContext(data: raw.baseAddress, width: W, height: H, bitsPerComponent: 8, bytesPerRow: W * 4, space: rgb,
                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: W, height: H))
}
var cut = [UInt8](repeating: 0, count: bw * bh * 4)
for y in 0..<bh {
    for x in 0..<bw {
        let s = ((y + y0) * W + (x + x0)) * 4
        let d = (y * bw + x) * 4
        let a = m[(y + y0) * W + (x + x0)]
        for c in 0..<4 { cut[d + c] = UInt8((Float(rgba[s + c]) * a).rounded()) }
    }
}
let data = Data(cut) as CFData
guard let provider = CGDataProvider(data: data),
      let out = CGImage(width: bw, height: bh, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: bw * 4, space: rgb,
                        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                        provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent),
      let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: outPath) as CFURL, UTType.png.identifier as CFString, 1, nil)
else { fail("cannot write \(outPath)") }
CGImageDestinationAddImage(dest, out, nil)
if !CGImageDestinationFinalize(dest) { fail("cannot write \(outPath)") }
emit([x0, y0, bw, bh], obs.allInstances.count)
