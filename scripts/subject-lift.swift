// A still image's subject, lifted out of its background: Apple Vision's subject lift
// (VNGenerateForegroundInstanceMaskRequest, macOS 14), for an image collage's look=cutout (docs/image-collage.md).
// src/tools/subject-lift.ts runs it and keeps the result under <analysis>/<image hash>.lift.png.
//
//   subject-lift <image> --out <cutout.png> [--pick largest|all]
//
// --pick largest (the default): the one foreground instance that covers the most of the image (the runner nearest
// the camera, not the ones behind); all: every instance. The PNG is the image with the mask as its alpha (Vision's
// soft edge, scaled to the image), cut to the subject's box plus a 2% margin. stdout is one JSON line:
//   {"size": [w, h], "box": [x, y, w, h] | null, "instances": n, "cut": ["bottom", …], "foot": f, "seconds": s}
// where f is the subject's lowest row as a share of the cut-out's height (the 2% margin is under it)
// with the box in the image's pixels, y down; box null (and no file) when Vision found no subject.
//
// The mask is choked a little (coverage below 0.25 dropped, the rest stretched), so the background's colour in the
// soft edge does not show as a fringe; and where the photo itself cuts the subject off (a runner cropped at the
// waist), the cut-out fades out over the last 15% of its box toward that edge instead of stopping on a line.
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write("subject-lift: \(msg)\n".data(using: .utf8)!)
    exit(2)
}

var args = Array(CommandLine.arguments.dropFirst())
guard let input = args.first, !input.hasPrefix("--") else { fail("usage: subject-lift <image> --out <cutout.png>") }
args.removeFirst()
var outPath = ""
var pick = "largest"
while !args.isEmpty {
    let flag = args.removeFirst()
    guard let value = args.first else { fail("\(flag) wants a value") }
    args.removeFirst()
    switch flag {
    case "--out": outPath = value
    case "--pick": pick = value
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

let handler = VNImageRequestHandler(cgImage: image, options: [:])
let lift = VNGenerateForegroundInstanceMaskRequest()
do { try handler.perform([lift]) } catch { fail("Vision: \(error)") }

/// the edges of the photo that cut the subject off ("bottom", "left", "right"), once known
var cutEdges: [String] = []
/// the subject's lowest row, as a share of the cut-out's height, once known
var footShare = 1.0

func emit(_ box: Any, _ n: Int) {
    let result: [String: Any] = [
        "size": [W, H], "box": box, "instances": n, "cut": cutEdges, "foot": footShare,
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
