import Foundation
import Vision
import AppKit

let path = CommandLine.arguments[1]
guard let img = NSImage(contentsOfFile: path), let tiff = img.tiffRepresentation,
      let rep = NSBitmapImageRep(data: tiff), let cg = rep.cgImage else {
    FileHandle.standardError.write("cannot read image\n".data(using: .utf8)!)
    exit(1)
}
func run(_ level: VNRequestTextRecognitionLevel) -> [String] {
    var out: [String] = []
    let req = VNRecognizeTextRequest { r, _ in
        guard let obs = r.results as? [VNRecognizedTextObservation] else { return }
        for o in obs {
            if let t = o.topCandidates(1).first {
                let b = o.boundingBox
                out.append(String(format: "%.3f %.3f %.3f %.3f", b.origin.x, b.origin.y, b.size.width, b.size.height) + "\t" + t.string)
            }
        }
    }
    req.recognitionLevel = level
    req.usesLanguageCorrection = false
    _ = try? VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
    return out
}
var lines = run(.fast)
if lines.count < 4 { lines = run(.accurate) }
print(lines.joined(separator: "\n"))
