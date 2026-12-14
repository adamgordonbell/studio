// Person matte of a still image: Apple Vision person segmentation (VNGeneratePersonSegmentationRequest, .accurate:
// one frame, so the slow level costs about a second) and face rectangles, for photo cards (docs/photo-cards.md).
// src/tools/still-matte.ts runs it and keeps the result under .studio/analysis/<image hash>.person.still.*.
//
//   person-matte-still <image> --out <matte.png> [--subject person|any] [--compute default|safe]
//
// --subject any: Vision's subject lift instead (VNGenerateForegroundInstanceMaskRequest, macOS 14), every
// foreground instance, for a photo whose subject is not a person (an object, an animal); faces as before.
// The matte is a greyscale PNG at the image's own size (Vision's mask scaled back up, high-quality resampling):
// luma is person coverage, 0..255. stdout is one JSON line:
//   {"size": [w, h], "mask": [mw, mh], "person": [x, y, w, h] | null, "faces": [[x, y, w, h], ...], "seconds": s,
//    "device": "default" | the safe device, "fallback": bool, "noisy": bool}
// with the boxes in image pixels, y down. `person` is the box of pixels at least half covered. A mask that is noise
// (below) is made again, with the faces, on the safe device: "fallback"; "noisy" when it is noise there too.
import Accelerate
import CoreML
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write("person-matte-still: \(msg)\n".data(using: .utf8)!)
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
/// A matte this thin is a second look on the safe device too, kept when that finds twice the person: a GPU that
/// has gone bad can answer with a few specks instead of a person (2026-12-13, the Radeon: 0.6% of the frame in
/// specks from edge to edge and no face, on photos the CPU cuts cleanly)
let THIN_COVER = 0.02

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
guard let input = args.first, !input.hasPrefix("--") else { fail("usage: person-matte-still <image> --out <matte.png>") }
args.removeFirst()
var outPath = ""
var subject = "person"
var safe = false
/// the safe device gave noise too: the CPU from then on
var cpuFirst = false
while !args.isEmpty {
    let flag = args.removeFirst()
    guard let value = args.first else { fail("\(flag) wants a value") }
    args.removeFirst()
    switch flag {
    case "--out": outPath = value
    case "--subject": subject = value
    case "--compute": safe = value == "safe"
    default: fail("unknown flag \(flag)")
    }
}
if outPath.isEmpty { fail("--out <matte.png> is required") }

let started = Date()
guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: input) as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
else { fail("\(input): not an image") }
let W = image.width
let H = image.height

var px = [UInt8](repeating: 0, count: W * H)
var MW = W, MH = H
var device = "default"
var fallback = false
var noisy = false
var faces = VNDetectFaceRectanglesRequest()

/// Vision's mask of the image (and its faces) into px, measured (maskCheck).
func analyse() -> (regions: Int, cover: Double) {
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    faces = VNDetectFaceRectanglesRequest()
    if safe { useSafeDevice(faces, cpu: cpuFirst) }
    px = [UInt8](repeating: 0, count: W * H)
    if subject == "any" {
        guard #available(macOS 14.0, *) else { fail("--subject any needs macOS 14") }
        let lift = VNGenerateForegroundInstanceMaskRequest()
        if safe { device = useSafeDevice(lift, cpu: cpuFirst) }
        do { try handler.perform([lift, faces]) } catch { fail("Vision: \(error)") }
        guard let obs = lift.results?.first else { return (1, 0) }
        // every instance, at the image's size (Vision scales it), coverage 0..1 as float
        guard let mask = try? obs.generateScaledMaskForImage(forInstances: obs.allInstances, from: handler)
        else { fail("Vision returned no subject mask") }
        var check = maskCheck(mask)
        if obs.allInstances.count > NOISE_REGIONS { check.regions = max(check.regions, obs.allInstances.count) }
        CVPixelBufferLockBaseAddress(mask, .readOnly)
        MW = CVPixelBufferGetWidth(mask)
        MH = CVPixelBufferGetHeight(mask)
        let rb = CVPixelBufferGetBytesPerRow(mask)
        let base = CVPixelBufferGetBaseAddress(mask)!
        for y in 0..<min(H, MH) {
            let row = base.advanced(by: y * rb).assumingMemoryBound(to: Float32.self)
            for x in 0..<min(W, MW) { px[y * W + x] = UInt8(max(0, min(255, (row[x] * 255).rounded()))) }
        }
        CVPixelBufferUnlockBaseAddress(mask, .readOnly)
        return check
    }
    let seg = VNGeneratePersonSegmentationRequest()
    seg.qualityLevel = .accurate
    seg.outputPixelFormat = kCVPixelFormatType_OneComponent8
    if safe { device = useSafeDevice(seg, cpu: cpuFirst) }
    do { try handler.perform([seg, faces]) } catch { fail("Vision: \(error)") }
    guard let mask = seg.results?.first?.pixelBuffer else { fail("Vision returned no mask") }

    // the mask, scaled to the image's size
    CVPixelBufferLockBaseAddress(mask, .readOnly)
    MW = CVPixelBufferGetWidth(mask)
    MH = CVPixelBufferGetHeight(mask)
    var src = vImage_Buffer(data: CVPixelBufferGetBaseAddress(mask)!, height: vImagePixelCount(MH),
                            width: vImagePixelCount(MW), rowBytes: CVPixelBufferGetBytesPerRow(mask))
    px.withUnsafeMutableBufferPointer { raw in
        var dst = vImage_Buffer(data: raw.baseAddress!, height: vImagePixelCount(H), width: vImagePixelCount(W), rowBytes: W)
        _ = vImageScale_Planar8(&src, &dst, nil, vImage_Flags(kvImageHighQualityResampling))
    }
    CVPixelBufferUnlockBaseAddress(mask, .readOnly)
    return maskCheck(mask)
}

let first = analyse()
if first.regions > NOISE_REGIONS || first.cover < THIN_COVER, !safe {
    // noise, or nothing: the safe device. Kept when the first was noise or the safe one finds a person.
    let (keepPx, keepMW, keepMH, keepFaces) = (px, MW, MH, faces)
    safe = true
    var second = analyse()
    if second.regions > NOISE_REGIONS && device != "cpu" {
        // the low-power GPU gave noise too: the CPU, the last resort
        cpuFirst = true
        second = analyse()
    }
    if first.regions > NOISE_REGIONS || second.cover >= max(PERSON_COVER, 2 * first.cover) {
        fallback = true
        noisy = second.regions > NOISE_REGIONS
    } else {
        (px, MW, MH, faces) = (keepPx, keepMW, keepMH, keepFaces)
        device = "default"
    }
} else if first.regions > NOISE_REGIONS {
    noisy = true
}

// the person's box: pixels at least half covered
var x0 = W, y0 = H, x1 = -1, y1 = -1
for y in 0..<H {
    let row = y * W
    for x in 0..<W where px[row + x] >= 128 {
        if x < x0 { x0 = x }
        if x > x1 { x1 = x }
        if y < y0 { y0 = y }
        if y > y1 { y1 = y }
    }
}

// write the grey PNG
let grey = CGColorSpaceCreateDeviceGray()
let data = Data(px) as CFData
guard let provider = CGDataProvider(data: data),
      let out = CGImage(width: W, height: H, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: W, space: grey,
                        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue), provider: provider,
                        decode: nil, shouldInterpolate: false, intent: .defaultIntent),
      let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: outPath) as CFURL, UTType.png.identifier as CFString, 1, nil)
else { fail("cannot write \(outPath)") }
CGImageDestinationAddImage(dest, out, nil)
if !CGImageDestinationFinalize(dest) { fail("cannot write \(outPath)") }

// Vision's boxes are normalised, y up
let faceBoxes: [[Int]] = (faces.results ?? []).map { f in
    let b = f.boundingBox
    return [Int(b.minX * Double(W)), Int((1 - b.maxY) * Double(H)), Int(b.width * Double(W)), Int(b.height * Double(H))]
}
let person: Any = x1 >= x0 ? [x0, y0, x1 - x0 + 1, y1 - y0 + 1] : NSNull()
let result: [String: Any] = [
    "size": [W, H], "mask": [MW, MH], "person": person, "faces": faceBoxes,
    "device": device, "fallback": fallback, "noisy": noisy,
    "seconds": (Date().timeIntervalSince(started) * 1000).rounded() / 1000,
]
let json = try! JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
print(String(data: json, encoding: .utf8)!)
