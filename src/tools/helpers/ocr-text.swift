// Text in images, by Apple Vision (VNRecognizeTextRequest, .accurate, no language correction: code and terminal
// text stay as written). For marks that find their target by text (docs/callouts.md, src/tools/ocr.ts).
//
//   ocr-text <image>…
//
// One JSON line per image: {file, width, height, lines: [{text, conf, box, words: [{text, box}]}]}. Boxes are
// fractions of the image, top-left origin: [x, y, w, h]. A word is a run of non-space characters of a line, its box
// Vision's own for that range of the line's characters.
import AppKit
import Foundation
import Vision

func box(_ r: CGRect) -> [Double] {
  let round = { (v: CGFloat) -> Double in (Double(v) * 1e5).rounded() / 1e5 }
  return [round(r.minX), round(1 - r.maxY), round(r.width), round(r.height)]
}

func recognize(_ path: String) throws -> [String: Any] {
  guard let image = NSImage(contentsOfFile: path),
    let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil)
  else { throw NSError(domain: "ocr", code: 1, userInfo: [NSLocalizedDescriptionKey: "cannot read \(path)"]) }
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = false
  request.minimumTextHeight = 0.008
  try VNImageRequestHandler(cgImage: cg, options: [:]).perform([request])
  var lines: [[String: Any]] = []
  for obs in request.results ?? [] {
    guard let cand = obs.topCandidates(1).first else { continue }
    let s = cand.string
    var words: [[String: Any]] = []
    var i = s.startIndex
    while i < s.endIndex {
      while i < s.endIndex && s[i].isWhitespace { i = s.index(after: i) }
      if i >= s.endIndex { break }
      var j = i
      while j < s.endIndex && !s[j].isWhitespace { j = s.index(after: j) }
      if let r = try? cand.boundingBox(for: i..<j) {
        words.append(["text": String(s[i..<j]), "box": box(r.boundingBox)])
      }
      i = j
    }
    lines.append(["text": s, "conf": Double(cand.confidence), "box": box(obs.boundingBox), "words": words])
  }
  return ["file": path, "width": cg.width, "height": cg.height, "lines": lines]
}

for path in CommandLine.arguments.dropFirst() {
  do {
    let out = try recognize(path)
    let data = try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
    print(String(data: data, encoding: .utf8)!)
  } catch {
    FileHandle.standardError.write("ocr-text: \(path): \(error.localizedDescription)\n".data(using: .utf8)!)
    exit(1)
  }
}
