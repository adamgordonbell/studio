// glass: record a window as it reaches the screen. Logs each frame the window server delivers: when it was
// displayed, the frame number studio-preview --stamp draws at the window's bottom right, a hash of the window
// above its bottom bar (the picture: equal hashes are the same picture) and a coarse luma grid of the window.
// usage (through ./glass, which launches the app so macOS asks Glass, not the terminal, for screen access):
//   glass <window-title-substring> <seconds> <out.tsv> [bar points, default 54]
// out.tsv starts with `# glass hz=<display refresh> w=<points> h=<points> thumb=8`, then a line a delivered frame:
// and <out>.gray holds a luma thumbnail (w/8 x h/8 bytes) of each frame with a stamp, in order.
//   display time (ns, mach clock)\tstatus (0 complete, 1 idle, …)\tstamp (-1: none read)\tpicture hash\t8x14 luma grid
// The stamp (renderer/src/bin/studio-preview/ui.rs, stamp()): 19 cells of 6x8 points ending 16 points from the
// right edge and 2 from the bottom: white, black, the frame number's 16 bits high first, odd parity.
import Foundation
import AppKit
import ScreenCaptureKit
import CoreMedia
import CoreVideo
import CoreGraphics

let args = CommandLine.arguments
guard args.count >= 4 else { print("usage: glass <title> <seconds> <out.tsv> [bar points]"); exit(2) }
let want = args[1], secs = Double(args[2])!, outPath = args[3]
let bar = args.count > 4 ? Int(args[4])! : 54
FileManager.default.createFile(atPath: outPath, contents: nil)
let out = FileHandle(forWritingAtPath: outPath)!
// <out>.gray: for each stamped frame, the window's luma at 1/8 of its points (mean of each 8x8), rows top first
FileManager.default.createFile(atPath: outPath + ".gray", contents: nil)
let thumbs = FileHandle(forWritingAtPath: outPath + ".gray")!
let T = 8
var tb = mach_timebase_info_data_t()
mach_timebase_info(&tb)

let cells = 19, cellW = 6, cellH = 8, right = 16, bottom = 2

final class Sink: NSObject, SCStreamOutput {
    var n = 0, stamped = 0
    func stream(_ s: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let att = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let info = att.first,
              let raw = info[.status] as? Int, let st = SCFrameStatus(rawValue: raw) else { return }
        let ticks = (info[.displayTime] as? UInt64) ?? 0
        let ns = ticks * UInt64(tb.numer) / UInt64(tb.denom)
        var fp = "-", stamp = -1, hash: UInt64 = 0
        if st == .complete, let pb = CMSampleBufferGetImageBuffer(sb) {
            CVPixelBufferLockBaseAddress(pb, .readOnly)
            let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb), bpr = CVPixelBufferGetBytesPerRow(pb)
            let base = CVPixelBufferGetBaseAddress(pb)!.assumingMemoryBound(to: UInt8.self)
            let luma = { (x: Int, y: Int) -> Int in
                let p = base + min(max(y, 0), h - 1) * bpr + min(max(x, 0), w - 1) * 4
                return (Int(p[0]) + 2 * Int(p[1]) + Int(p[2])) / 4
            }
            // the stamp: a cell is white when its middle is; the guards and the parity must agree
            let x0 = w - right - cells * cellW, yc = h - bottom - cellH / 2
            let bits = (0..<cells).map { luma(x0 + $0 * cellW + cellW / 2, yc) > 128 }
            if bits[0] && !bits[1] {
                var v = 0, ones = 0
                for b in bits[2..<18] { v = v << 1 | (b ? 1 : 0); ones += b ? 1 : 0 }
                if (ones % 2 == 1) == bits[18] { stamp = v; stamped += 1 }
            }
            if stamp >= 0 {
                let tw = w / T, th = h / T
                var t = [UInt8](repeating: 0, count: tw * th)
                for ty in 0..<th { for tx in 0..<tw {
                    var sum = 0
                    for dy in stride(from: 0, to: T, by: 2) { for dx in stride(from: 0, to: T, by: 2) {
                        let p = base + (ty * T + dy) * bpr + (tx * T + dx) * 4
                        sum += (Int(p[0]) + 2 * Int(p[1]) + Int(p[2])) / 4 } }
                    t[ty * tw + tx] = UInt8(sum / (T * T / 4))
                } }
                thumbs.write(Data(t))
            }
            // FNV-1a over the window above the bar (every other pixel)
            hash = 0xcbf29ce484222325
            var y = 0
            while y < h - bar { var x = 0; while x < w {
                let p = base + y * bpr + x * 4
                for c in 0..<3 { hash = (hash ^ UInt64(p[c])) &* 0x100000001b3 }
                x += 2 }; y += 2 }
            // 8x14 grid of mean luma (BGRA)
            var grid: [String] = []
            let gx = 8, gy = 14
            for cy in 0..<gy { for cx in 0..<gx {
                var sum = 0, cnt = 0
                let x0 = cx * w / gx, x1 = (cx + 1) * w / gx, y0 = cy * h / gy, y1 = (cy + 1) * h / gy
                var y = y0; while y < y1 { var x = x0; while x < x1 {
                    let p = base + y * bpr + x * 4; sum += Int(p[1]); cnt += 1; x += 4 }; y += 4 }
                grid.append(String(sum / max(cnt, 1)))
            } }
            fp = grid.joined(separator: ",")
            CVPixelBufferUnlockBaseAddress(pb, .readOnly)
        }
        out.write("\(ns)\t\(raw)\t\(stamp)\t\(String(hash, radix: 16))\t\(fp)\n".data(using: .utf8)!)
        n += 1
    }
}

/// The refresh rate of the display the window is on (the built-in panel's mode can say 0: its maximum then).
func refreshHz(_ win: SCWindow, _ displays: [SCDisplay]) -> Double {
    let mid = CGPoint(x: win.frame.midX, y: win.frame.midY)
    let d = displays.first(where: { $0.frame.contains(mid) }) ?? displays.first
    if let d, let mode = CGDisplayCopyDisplayMode(d.displayID), mode.refreshRate > 0 { return mode.refreshRate }
    return Double(NSScreen.screens.map { $0.maximumFramesPerSecond }.max() ?? 60)
}

let app = NSApplication.shared  // connects to the window server (ScreenCaptureKit needs it)
app.setActivationPolicy(.prohibited)
let sink = Sink()
var stream: SCStream?
Task {
    do {
        // the window can take a moment to appear: look for it for up to 30 s
        var found: (SCWindow, [SCDisplay])?
        for _ in 0..<60 {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            if let w = content.windows.first(where: { ($0.title ?? "").contains(want) }) { found = (w, content.displays); break }
            try await Task.sleep(nanoseconds: 500_000_000)
        }
        guard let (win, displays) = found else {
            print("no window titled *\(want)* within 30 s")
            exit(1)
        }
        let hz = refreshHz(win, displays)
        print("window: \(win.title ?? "") \(win.frame) at \(hz) Hz")
        out.write("# glass hz=\(hz) w=\(Int(win.frame.width)) h=\(Int(win.frame.height)) thumb=\(T)\n".data(using: .utf8)!)
        let cfg = SCStreamConfiguration()
        cfg.width = Int(win.frame.width); cfg.height = Int(win.frame.height)
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: 240)
        cfg.queueDepth = 8
        cfg.showsCursor = false
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        let s = SCStream(filter: SCContentFilter(desktopIndependentWindow: win), configuration: cfg, delegate: nil)
        try s.addStreamOutput(sink, type: .screen, sampleHandlerQueue: DispatchQueue(label: "glass"))
        try await s.startCapture()
        stream = s
        print("recording \(secs)s")
        try await Task.sleep(nanoseconds: UInt64(secs * 1e9))
        try? await s.stopCapture()  // already stopped when the window closed first
        print("frames delivered: \(sink.n), stamped: \(sink.stamped)")
        exit(0)
    } catch {
        print("error: \(error)")
        exit(1)
    }
}
RunLoop.main.run()
