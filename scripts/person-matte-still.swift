// Person matte of a still image: Apple Vision person segmentation (VNGeneratePersonSegmentationRequest, .accurate:
// one frame, so the slow level costs about a second) and face rectangles, for photo cards (docs/photo-cards.md).
// src/tools/still-matte.ts runs it and keeps the result under .studio/analysis/<image hash>.person.still.*.
//
//   person-matte-still <image> --out <matte.png> [--subject person|any]
//
// --subject any: Vision's subject lift instead (VNGenerateForegroundInstanceMaskRequest, macOS 14), every
// foreground instance, for a photo whose subject is not a person (an object, an animal); faces as before.
// The matte is a greyscale PNG at the image's own size (Vision's mask scaled back up, high-quality resampling):
// luma is person coverage, 0..255. stdout is one JSON line:
//   {"size": [w, h], "mask": [mw, mh], "person": [x, y, w, h] | null, "faces": [[x, y, w, h], ...], "seconds": s}
// with the boxes in image pixels, y down. `person` is the box of pixels at least half covered.
import Accelerate
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write("person-matte-still: \(msg)\n".data(using: .utf8)!)
    exit(2)
}

var args = Array(CommandLine.arguments.dropFirst())
guard let input = args.first, !input.hasPrefix("--") else { fail("usage: person-matte-still <image> --out <matte.png>") }
args.removeFirst()
var outPath = ""
var subject = "person"
while !args.isEmpty {
    let flag = args.removeFirst()
    guard let value = args.first else { fail("\(flag) wants a value") }
    args.removeFirst()
    switch flag {
    case "--out": outPath = value
    case "--subject": subject = value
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

let faces = VNDetectFaceRectanglesRequest()
let handler = VNImageRequestHandler(cgImage: image, options: [:])
var px = [UInt8](repeating: 0, count: W * H)
var MW = W, MH = H
if subject == "any" {
    guard #available(macOS 14.0, *) else { fail("--subject any needs macOS 14") }
    let lift = VNGenerateForegroundInstanceMaskRequest()
    do { try handler.perform([lift, faces]) } catch { fail("Vision: \(error)") }
    if let obs = lift.results?.first {
        // every instance, at the image's size (Vision scales it), coverage 0..1 as float
        guard let mask = try? obs.generateScaledMaskForImage(forInstances: obs.allInstances, from: handler)
        else { fail("Vision returned no subject mask") }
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
    }
} else {
    let seg = VNGeneratePersonSegmentationRequest()
    seg.qualityLevel = .accurate
    seg.outputPixelFormat = kCVPixelFormatType_OneComponent8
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
    "seconds": (Date().timeIntervalSince(started) * 1000).rounded() / 1000,
]
let json = try! JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
print(String(data: json, encoding: .utf8)!)
