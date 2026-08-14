// macocr — 用 macOS 内置 Vision 框架做本地 OCR（无需联网、无需下载模型）。
// 支持中文 + 英文识别，输出按阅读顺序（从上到下、从左到右）排列的文本。
//
// 用法:
//   macocr <图片路径> [更多图片...]
//   macocr --json <图片路径>     # 输出 JSON（含文本和归一化坐标）
//   macocr --classify <图片路径> # 额外输出 Vision 内置场景分类标签
//
// 编译: swiftc -O macocr.swift -o macocr

import Foundation
import AppKit
import Vision

struct TextLine: Codable {
    let text: String
    let confidence: Float
    let x: Double   // 归一化 0~1，左为 0
    let y: Double   // 归一化 0~1，上为 0（已翻转，方便按屏幕坐标理解）
    let width: Double
    let height: Double
}

func ocrImage(_ path: String, wantJSON: Bool, wantClassify: Bool) -> Bool {
    guard let img = NSImage(contentsOfFile: path),
          let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        FileHandle.standardError.write("错误: 无法读取图片 \(path)\n".data(using: .utf8)!)
        return false
    }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["zh-Hans", "en-US"]

    var classifyRequest: VNClassifyImageRequest?
    if wantClassify {
        classifyRequest = VNClassifyImageRequest()
    }

    let handler = VNImageRequestHandler(cgImage: cg, options: [:])
    do {
        var requests: [VNRequest] = [request]
        if let c = classifyRequest { requests.append(c) }
        try handler.perform(requests)
    } catch {
        FileHandle.standardError.write("错误: OCR 失败 \(path): \(error)\n".data(using: .utf8)!)
        return false
    }

    let results = request.results ?? []

    if wantJSON {
        var lines: [TextLine] = []
        for obs in results {
            guard let cand = obs.topCandidates(1).first else { continue }
            let b = obs.boundingBox  // 归一化，原点在左下
            lines.append(TextLine(
                text: cand.string,
                confidence: cand.confidence,
                x: b.minX,
                y: 1.0 - b.maxY,   // 翻转为“上为 0”
                width: b.width,
                height: b.height
            ))
        }
        // 按行从上到下排序（y 小者在上），同 y 组内从左到右
        lines.sort { a, b in
            if abs(a.y - b.y) > 0.02 { return a.y < b.y }
            return a.x < b.x
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        if let data = try? encoder.encode(lines) {
            print(String(data: data, encoding: .utf8)!)
        }
    } else {
        // 按行分组输出，保持阅读顺序
        var items: [(text: String, y: Double, x: Double)] = []
        for obs in results {
            guard let cand = obs.topCandidates(1).first else { continue }
            let b = obs.boundingBox
            items.append((cand.string, 1.0 - b.midY, b.minX))
        }
        items.sort { a, b in
            if abs(a.y - b.y) > 0.02 { return a.y < b.y }
            return a.x < b.x
        }
        // 无文本时输出为空（供调用方区分"没有文字"与"识别失败"）
        for item in items {
            print(item.text)
        }
    }

    if wantClassify, let c = classifyRequest {
        let labels = (c.results ?? [])
            .sorted { $0.confidence > $1.confidence }
            .prefix(5)
            .map { "\($0.identifier)(\(String(format: "%.2f", $0.confidence)))" }
            .joined(separator: ", ")
        if !labels.isEmpty {
            print("[场景分类] \(labels)")
        }
    }
    return true
}

// ── 入口 ──
var wantJSON = false
var wantClassify = false
var paths: [String] = []

for arg in CommandLine.arguments.dropFirst() {
    switch arg {
    case "--json": wantJSON = true
    case "--classify": wantClassify = true
    default: paths.append(arg)
    }
}

if paths.isEmpty {
    print("用法: macocr [--json] [--classify] <图片路径> ...")
    exit(2)
}

var allOK = true
for p in paths {
    if !wantJSON {
        // 文件头输出到 stderr，stdout 只保留纯识别结果（供程序化消费）
        FileHandle.standardError.write("═══ \(p) ═══\n".data(using: .utf8)!)
    }
    if !ocrImage(p, wantJSON: wantJSON, wantClassify: wantClassify) {
        allOK = false
    }
}
exit(allOK ? 0 : 1)
