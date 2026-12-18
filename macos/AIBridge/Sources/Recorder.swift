// Window recorder: ScreenCaptureKit (one window + its app's audio, optionally the
// microphone as a second audio track — macOS 15+) → AVAssetWriter (H.264 + AAC, mp4
// written straight to disk) with a steps journal.
//
// Lives in the menu-bar app so the "Screen & System Audio Recording" permission
// belongs to *this app* and not to the terminal / Claude. The CLI talks to it over
// a unix socket (see Control.swift); the server drops click/type/key/navigate events
// into <recId>.events.jsonl while a recording is active.

import Foundation
import ScreenCaptureKit
import AVFoundation
import CoreMedia
import CoreGraphics
import AppKit

struct RecError: Error { let code: String; let message: String }

/// What a recording captures: one window (its app's sound) or a whole display (all system sound).
enum CaptureSource {
    case window(SCWindow)
    case display(SCDisplay)
}

/// Where finished recordings go when the caller hands the saving to the app (menu bar, extension).
let defaultScreenDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Documents/Screen Recordings")

func expandPath(_ s: String) -> URL {
    let e = (s as NSString).expandingTildeInPath
    return URL(fileURLWithPath: e)
}

/// "2026-12-17 17-05 Meet - abc.mp4": local start time + a file-safe label.
func recordingFileName(start: Date, label: String) -> String {
    let f = DateFormatter(); f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = "yyyy-MM-dd HH-mm"
    var l = label.replacingOccurrences(of: "🔊", with: "")
    for suffix in [" - Google Chrome", " — Google Chrome"] { if let r = l.range(of: suffix) { l = String(l[..<r.lowerBound]) } }
    l = l.components(separatedBy: CharacterSet(charactersIn: "/\\:*?\"<>|").union(.controlCharacters)).joined(separator: " ")
    l = l.split(separator: " ").joined(separator: " ")
    if l.count > 80 { l = String(l.prefix(80)).trimmingCharacters(in: .whitespaces) }
    return "\(f.string(from: start))\(l.isEmpty ? "" : " " + l).mp4"
}

func uniqueURL(_ u: URL) -> URL {
    let fm = FileManager.default
    if !fm.fileExists(atPath: u.path) { return u }
    let base = u.deletingPathExtension().path, ext = u.pathExtension
    var i = 2
    while fm.fileExists(atPath: "\(base) \(i).\(ext)") { i += 1 }
    return URL(fileURLWithPath: "\(base) \(i).\(ext)")
}

func findFfmpeg() -> String? {
    var c = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]
    if let env = ProcessInfo.processInfo.environment["AI_BRIDGE_FFMPEG"] { c.insert(env, at: 0) }
    return c.first { FileManager.default.isExecutableFile(atPath: $0) }
}

/// src has two audio tracks (the captured sound and the microphone) → dst with one mixed track, video copied.
func mixTracks(ffmpeg: String, src: URL, dst: URL) async -> String? {
    await withCheckedContinuation { (c: CheckedContinuation<String?, Never>) in
        let p = Process()
        p.executableURL = URL(fileURLWithPath: ffmpeg)
        p.arguments = ["-hide_banner", "-loglevel", "error", "-y", "-i", src.path,
                       "-filter_complex", "[0:a:0][0:a:1]amix=inputs=2:duration=longest:normalize=0[a]",
                       "-map", "0:v:0", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", dst.path]
        let err = Pipe(); p.standardError = err; p.standardOutput = FileHandle.nullDevice
        p.terminationHandler = { proc in
            let tail = String(data: err.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
                .split(separator: "\n").last.map(String.init) ?? ""
            c.resume(returning: proc.terminationStatus == 0 ? nil : "ffmpeg exited \(proc.terminationStatus): \(tail)")
        }
        do { try p.run() } catch { c.resume(returning: "ffmpeg did not start: \(error.localizedDescription)") }
    }
}

let permissionMessage =
    "Screen recording is not allowed for AI Browser Bridge. Open System Settings → Privacy & Security → " +
    "Screen & System Audio Recording, turn on “AI Browser Bridge” (add it with + if missing; " +
    "/Applications/AI Browser Bridge.app), then quit and reopen the app and retry."

final class Recording: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let id: String
    let mp4: URL
    let eventsURL: URL
    let activeURL: URL
    let windowTitle: String
    let appName: String
    let windowID: UInt32
    let fps: Int
    let wantAudio: Bool
    let wantMic: Bool
    let size: (w: Int, h: Int)
    let cropRect: CGRect?
    /// set by the hub: the app files the finished mp4 itself (see RecorderHub.stop)
    var saveDir: URL?
    var saveName: String?

    private let q = DispatchQueue(label: "ai-bridge.recorder.samples")
    private var stream: SCStream?
    private var writer: AVAssetWriter!
    private var vIn: AVAssetWriterInput!
    private var aIn: AVAssetWriterInput?
    private var mIn: AVAssetWriterInput?

    private var started = false
    private var finalized = false
    private var firstPTS = CMTime.invalid
    private var lastPTS = CMTime.invalid
    private(set) var firstEpoch: Double = 0
    private(set) var frames = 0
    private(set) var audioBuffers = 0
    private(set) var micBuffers = 0
    private(set) var failure: String?
    var note: String?
    private(set) var durationSec: Double = 0
    private var marks: [[String: Any]] = []
    let startedWall = Date()

    init(id: String, dir: URL, source: CaptureSource, fps: Int, audio: Bool, cursor: Bool, mic: Bool = false, crop: (top: Double, width: Double)? = nil) async throws {
        self.id = id
        mp4 = dir.appendingPathComponent("\(id).mp4")
        eventsURL = dir.appendingPathComponent("\(id).events.jsonl")
        activeURL = dir.appendingPathComponent("\(id).active")
        let filter: SCContentFilter
        let frame: CGRect
        switch source {
        case .window(let window):
            filter = SCContentFilter(desktopIndependentWindow: window)
            frame = window.frame
            windowTitle = window.title ?? ""
            appName = window.owningApplication?.applicationName ?? ""
            windowID = window.windowID
        case .display(let d):
            filter = SCContentFilter(display: d, excludingApplications: [], exceptingWindows: [])
            frame = d.frame
            windowTitle = "Весь экран"
            appName = ""
            windowID = 0
        }
        self.fps = fps
        wantAudio = audio
        var micOn = false
        if mic, #available(macOS 15.0, *) { micOn = true }
        wantMic = micOn

        var scale: CGFloat = NSScreen.main?.backingScaleFactor ?? 2
        if #available(macOS 14.0, *) { scale = CGFloat(SCShareableContent.info(for: filter).pointPixelScale) }
        // area "content": cut `top` points off the window (tab strip, address bar, bookmarks, infobars)
        // and keep the page. The rect is fixed at start and never recomputed.
        var rect = CGRect(x: 0, y: 0, width: frame.width, height: frame.height)
        if let c = crop {
            let top = min(max(c.top, 0), frame.height - 50)
            rect = CGRect(x: 0, y: top, width: min(c.width, frame.width), height: frame.height - top)
        }
        let w = max(2, Int((rect.width * scale).rounded()) & ~1)
        let h = max(2, Int((rect.height * scale).rounded()) & ~1)
        size = (w, h)
        cropRect = crop == nil ? nil : rect
        super.init()

        let cfg = SCStreamConfiguration()
        cfg.width = w; cfg.height = h
        if crop != nil { cfg.sourceRect = rect }
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        cfg.showsCursor = cursor
        cfg.queueDepth = 6
        cfg.scalesToFit = true          // window resized mid-recording → content is rescaled into the fixed frame
        if #available(macOS 14.0, *) { cfg.preservesAspectRatio = true }
        if audio {
            cfg.capturesAudio = true
            cfg.excludesCurrentProcessAudio = true
            cfg.sampleRate = 48000
            cfg.channelCount = 2
        }
        if micOn, #available(macOS 15.0, *) {
            cfg.captureMicrophone = true   // the default input device; its sound is a track of its own
        }

        try? FileManager.default.removeItem(at: mp4)
        writer = try AVAssetWriter(outputURL: mp4, fileType: .mp4)
        let bitrate = min(max(Int(Double(w * h * fps) * 0.07), 4_000_000), 24_000_000)
        vIn = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: w, AVVideoHeightKey: h,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: bitrate,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                AVVideoMaxKeyFrameIntervalKey: fps * 2,
                AVVideoExpectedSourceFrameRateKey: fps,
            ],
        ])
        vIn.expectsMediaDataInRealTime = true
        writer.add(vIn)
        if audio {
            let a = AVAssetWriterInput(mediaType: .audio, outputSettings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 48000, AVNumberOfChannelsKey: 2, AVEncoderBitRateKey: 128_000,
            ])
            a.expectsMediaDataInRealTime = true
            writer.add(a)
            aIn = a
        }
        if micOn {
            let m = AVAssetWriterInput(mediaType: .audio, outputSettings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 48000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 96_000,
            ])
            m.expectsMediaDataInRealTime = true
            writer.add(m)
            mIn = m
        }
        guard writer.startWriting() else { throw RecError(code: "writer", message: writer.error?.localizedDescription ?? "cannot start writer") }

        let s = SCStream(filter: filter, configuration: cfg, delegate: self)
        try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: q)
        if audio { try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: q) }
        if micOn, #available(macOS 15.0, *) { try s.addStreamOutput(self, type: .microphone, sampleHandlerQueue: q) }
        stream = s
        try await s.startCapture()
    }

    // MARK: samples (all on q)

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard sb.isValid, !finalized else { return }
        switch type {
        case .screen:
            guard let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
                  let raw = atts.first?[.status] as? Int, raw == SCFrameStatus.complete.rawValue,
                  CMSampleBufferGetImageBuffer(sb) != nil else { return }
            let pts = CMSampleBufferGetPresentationTimeStamp(sb)
            if !started {
                started = true
                firstPTS = pts
                let lag = CMTimeGetSeconds(CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), pts))
                firstEpoch = Date().timeIntervalSince1970 - max(0, lag)
                writer.startSession(atSourceTime: pts)
                try? "{\"recId\":\"\(id)\",\"firstEpoch\":\(firstEpoch)}".write(to: activeURL, atomically: true, encoding: .utf8)
            }
            if vIn.isReadyForMoreMediaData, writer.status == .writing {
                vIn.append(sb); frames += 1; lastPTS = pts
            }
        case .audio:
            guard started, let a = aIn, a.isReadyForMoreMediaData, writer.status == .writing,
                  CMTimeCompare(CMSampleBufferGetPresentationTimeStamp(sb), firstPTS) >= 0 else { return }
            if a.append(sb) { audioBuffers += 1 }
        default:
            if #available(macOS 15.0, *), type == .microphone {
                guard started, let m = mIn, m.isReadyForMoreMediaData, writer.status == .writing,
                      CMTimeCompare(CMSampleBufferGetPresentationTimeStamp(sb), firstPTS) >= 0 else { return }
                if m.append(sb) { micBuffers += 1 }
            }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        // window closed / display went away: keep what we have, make the file valid
        failure = error.localizedDescription
        Task { await self.finalize(stopStream: false) }
    }

    // MARK: control

    func addMark(_ label: String, extra: [String: Any]) -> Double {
        let t = started ? Date().timeIntervalSince1970 - firstEpoch : 0
        q.sync {
            var m: [String: Any] = ["t": (t * 1000).rounded() / 1000, "type": "mark", "label": label]
            for (k, v) in extra { m[k] = v }
            marks.append(m)
        }
        return t
    }

    func marksSnapshot() -> [[String: Any]] { q.sync { marks } }
    var started_: Bool { q.sync { started } }

    /// Stop capture and close the file. Safe to call twice.
    func finalize(stopStream: Bool = true) async {
        if stopStream, let s = stream { try? await s.stopCapture() }
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            q.async { [self] in
                if finalized { c.resume(); return }
                finalized = true
                guard started else { writer.cancelWriting(); c.resume(); return }
                let now = CMClockGetTime(CMClockGetHostTimeClock())
                // end the session "now" (not at the last frame): a static page sends few frames,
                // the video must still last as long as the recording did
                let end = stopStream ? now : lastPTS
                durationSec = max(0, CMTimeGetSeconds(CMTimeSubtract(end, firstPTS)))
                vIn.markAsFinished(); aIn?.markAsFinished(); mIn?.markAsFinished()
                writer.endSession(atSourceTime: end)
                writer.finishWriting {
                    if self.writer.status == .failed { self.failure = self.writer.error?.localizedDescription }
                    c.resume()
                }
            }
        }
        try? FileManager.default.removeItem(at: activeURL)
    }
}

actor RecorderHub {
    let dir: URL
    private var recs: [String: Recording] = [:]

    init(stateDir: URL) {
        dir = stateDir.appendingPathComponent("recordings")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        // leftovers from a crashed run must not make the server log events forever
        if let items = try? FileManager.default.contentsOfDirectory(atPath: dir.path) {
            for f in items where f.hasSuffix(".active") { try? FileManager.default.removeItem(at: dir.appendingPathComponent(f)) }
        }
    }

    func handle(cmd: String, params: [String: Any]) async -> [String: Any] {
        do {
            switch cmd {
            case "recordStart": return try await start(params)
            case "recordStop": return try await stop(params)
            case "recordStatus": return status()
            case "recordWindows": return try await windows(thumbs: (params["thumbs"] as? Bool) == true)
            case "recordResolve":
                let win = try await findWindow((params["window"] as? String) ?? "")
                return ["ok": true, "title": win.title ?? "", "app": win.owningApplication?.applicationName ?? "",
                        "width": win.frame.width, "height": win.frame.height]
            case "mark": return try mark(params)
            default: throw RecError(code: "unknown", message: "unknown command \(cmd)")
            }
        } catch let e as RecError {
            return ["ok": false, "code": e.code, "error": e.message]
        } catch {
            return ["ok": false, "code": "error", "error": error.localizedDescription]
        }
    }

    private func findWindow(_ spec: String) async throws -> SCWindow {
        if !CGPreflightScreenCaptureAccess() {
            _ = CGRequestScreenCaptureAccess()   // shows the system prompt the first time
            throw RecError(code: "permission", message: permissionMessage)
        }
        let content: SCShareableContent
        do { content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true) }
        catch { throw RecError(code: "permission", message: permissionMessage + " (\(error.localizedDescription))") }

        let all = content.windows.filter {
            $0.windowLayer == 0 && $0.frame.width >= 200 && $0.frame.height >= 100 && $0.owningApplication != nil
        }
        var s = spec.trimmingCharacters(in: .whitespaces)
        if s.isEmpty { s = "app=Google Chrome" }
        let needle: String
        let match: (SCWindow) -> Bool
        if s.lowercased().hasPrefix("app=") {
            needle = String(s.dropFirst(4)).lowercased()
            match = { w in
                let a = w.owningApplication
                return (a?.applicationName ?? "").lowercased().contains(needle) || (a?.bundleIdentifier ?? "").lowercased() == needle
            }
        } else {
            needle = s.lowercased()
            match = { ($0.title ?? "").lowercased().contains(needle) }
        }
        let hits = all.filter(match)
        guard !hits.isEmpty else {
            let titles = all.prefix(12).map { "\($0.owningApplication?.applicationName ?? "?"): \($0.title ?? "")" }
            throw RecError(code: "no_window", message: "no on-screen window matches “\(spec.isEmpty ? "app=Google Chrome" : spec)”. Visible: \(titles.joined(separator: " | "))")
        }
        return hits.first(where: { $0.isActive }) ?? hits[0]
    }

    private func shareable() async throws -> SCShareableContent {
        if !CGPreflightScreenCaptureAccess() {
            _ = CGRequestScreenCaptureAccess()
            throw RecError(code: "permission", message: permissionMessage)
        }
        do { return try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true) }
        catch { throw RecError(code: "permission", message: permissionMessage + " (\(error.localizedDescription))") }
    }

    /// A small JPEG of what this filter shows (the picker's previews, like a browser's "share your screen"
    /// dialog), as a data: URL; nil before macOS 14 or when the capture fails.
    private func thumbnail(_ filter: SCContentFilter, aspect: Double, width: Int = 360) async -> String? {
        guard #available(macOS 14.0, *) else { return nil }
        let cfg = SCStreamConfiguration()
        cfg.width = width
        cfg.height = max(40, Int(Double(width) / max(aspect, 0.2)))
        cfg.showsCursor = false
        cfg.scalesToFit = true
        guard let img = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) else { return nil }
        let rep = NSBitmapImageRep(cgImage: img)
        guard let jpg = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.6]) else { return nil }
        return "data:image/jpeg;base64," + jpg.base64EncodedString()
    }

    /// On-screen windows a person would pick from, front to back (CoreGraphics order), and the displays;
    /// with thumbs, a preview of each (the first 24 windows).
    private func windows(thumbs: Bool = false) async throws -> [String: Any] {
        let content = try await shareable()
        let byID = Dictionary(content.windows.map { ($0.windowID, $0) }, uniquingKeysWith: { a, _ in a })
        let order = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? [])
            .compactMap { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value }
        let me = ProcessInfo.processInfo.processIdentifier
        let wins = order.compactMap { byID[$0] }.filter {
            $0.windowLayer == 0 && $0.frame.width >= 200 && $0.frame.height >= 100 && $0.owningApplication != nil
                && $0.owningApplication?.processID != me && !($0.title ?? "").isEmpty
        }
        var list: [[String: Any]] = wins.map { w in
            ["id": Int(w.windowID), "app": w.owningApplication?.applicationName ?? "", "title": w.title ?? "",
             "w": Int(w.frame.width), "h": Int(w.frame.height)]
        }
        let names: [CGDirectDisplayID: String] = Dictionary(NSScreen.screens.compactMap { sc in
            (sc.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber).map { ($0.uint32Value, sc.localizedName) }
        }, uniquingKeysWith: { a, _ in a })
        var displays: [[String: Any]] = content.displays.map {
            ["id": Int($0.displayID), "w": $0.width, "h": $0.height, "name": names[$0.displayID] ?? "", "main": $0.displayID == CGMainDisplayID()]
        }
        if thumbs {
            for (i, w) in wins.prefix(24).enumerated() {
                list[i]["thumb"] = await thumbnail(SCContentFilter(desktopIndependentWindow: w), aspect: Double(w.frame.width / max(w.frame.height, 1)))
            }
            for (i, d) in content.displays.enumerated() {
                displays[i]["thumb"] = await thumbnail(SCContentFilter(display: d, excludingWindows: []), aspect: Double(d.width) / Double(max(d.height, 1)), width: 480)
            }
        }
        return ["ok": true, "windows": list, "displays": displays]
    }

    private func start(_ p: [String: Any]) async throws -> [String: Any] {
        let spec = (p["window"] as? String) ?? ""
        let fps = min(max((p["fps"] as? Int) ?? 30, 1), 60)
        let audio = (p["audio"] as? Bool) ?? true
        let cursor = (p["cursor"] as? Bool) ?? true
        if let busy = recs.values.first(where: { $0.saveDir != nil }), p["saveDir"] != nil {
            throw RecError(code: "busy", message: "уже идёт запись «\(busy.windowTitle)» — сначала остановите её")
        }
        let source: CaptureSource
        if (p["display"] as? Bool) == true || p["displayId"] != nil {
            // {"display":true} → the main display; {"displayId":N} → that one
            let content = try await shareable()
            let want = (p["displayId"] as? NSNumber)?.uint32Value ?? CGMainDisplayID()
            guard let disp = content.displays.first(where: { $0.displayID == want }) ?? content.displays.first else {
                throw RecError(code: "no_window", message: "no display to record")
            }
            source = .display(disp)
        } else if let wid = (p["windowId"] as? NSNumber)?.uint32Value {
            let content = try await shareable()
            guard let w = content.windows.first(where: { $0.windowID == wid }) else {
                throw RecError(code: "no_window", message: "окно закрыто или свёрнуто — выберите другое")
            }
            source = .window(w)
        } else {
            source = .window(try await findWindow(spec))
        }
        // microphone: asked for → needs its own permission (the system prompt comes the first time);
        // refused or an old macOS → the recording goes on without it and says so
        var mic = (p["mic"] as? Bool) ?? false
        var micNote: String? = nil
        if mic {
            if #available(macOS 15.0, *) {
                var st = AVCaptureDevice.authorizationStatus(for: .audio)
                if st == .notDetermined {
                    _ = await AVCaptureDevice.requestAccess(for: .audio)
                    st = AVCaptureDevice.authorizationStatus(for: .audio)
                }
                if st != .authorized {
                    mic = false
                    micNote = "микрофон не записан: нет доступа — Системные настройки → Конфиденциальность и безопасность → Микрофон → AI Browser Bridge"
                }
            } else { mic = false; micNote = "микрофон не записан: нужна macOS 15 или новее" }
        }
        var crop: (top: Double, width: Double)? = nil
        if let c = p["crop"] as? [String: Any], let t = (c["top"] as? NSNumber)?.doubleValue, let w = (c["width"] as? NSNumber)?.doubleValue {
            crop = (t, w)
        }
        let id = "rec-" + String(UUID().uuidString.prefix(8).lowercased())
        let r: Recording
        do { r = try await Recording(id: id, dir: dir, source: source, fps: fps, audio: audio, cursor: cursor, mic: mic, crop: crop) }
        catch let e as RecError { throw e }
        catch {
            let m = error.localizedDescription
            if m.lowercased().contains("declined") || m.lowercased().contains("permission") { throw RecError(code: "permission", message: permissionMessage) }
            throw RecError(code: "start", message: "cannot start capture: \(m)")
        }
        recs[id] = r
        if let n = micNote { r.note = n }
        if let sd = p["saveDir"] as? String, !sd.isEmpty { r.saveDir = expandPath(sd) }
        if let n = p["name"] as? String, !n.isEmpty { r.saveName = n }
        // so the server starts logging immediately (firstEpoch is rewritten at the first frame)
        try? "{\"recId\":\"\(id)\"}".write(to: r.activeURL, atomically: true, encoding: .utf8)
        return ["ok": true, "recId": id, "window": ["title": r.windowTitle, "app": r.appName, "id": Int(r.windowID)],
                "size": ["w": r.size.w, "h": r.size.h], "area": crop == nil ? "window" : "content", "fps": fps, "audio": audio, "cursor": cursor, "mic": r.wantMic,
                "audioScope": audio ? "app (all windows of \(r.appName))" : "none"].merging(micNote.map { ["micNote": $0] } ?? [:]) { a, _ in a }
    }

    /// File the finished mp4 where the caller asked at start: mix the microphone into the sound when
    /// there is one (ffmpeg; on failure the two-track file is kept and the warning says so).
    private func save(_ r: Recording, into dir: URL, _ out: inout [String: Any]) async throws {
        let fm = FileManager.default
        do { try fm.createDirectory(at: dir, withIntermediateDirectories: true) }
        catch { throw RecError(code: "save", message: "cannot create \(dir.path): \(error.localizedDescription)") }
        let dst = uniqueURL(dir.appendingPathComponent(r.saveName ?? recordingFileName(start: r.startedWall, label: r.windowTitle)))
        var warnings: [String] = [out["warning"] as? String, out["micNote"] as? String].compactMap { $0 }
        var mixed = false
        // the microphone alone (window sound off) is the file's only audio track: nothing to mix
        if r.wantMic && r.micBuffers > 0 && r.wantAudio && r.audioBuffers > 0 {
            if let ff = findFfmpeg() {
                if let e = await mixTracks(ffmpeg: ff, src: r.mp4, dst: dst) {
                    try? fm.removeItem(at: dst)
                    warnings.append("голос и звук остались двумя дорожками (\(e))")
                } else { mixed = true; try? fm.removeItem(at: r.mp4) }
            } else { warnings.append("голос и звук остались двумя дорожками: ffmpeg не найден") }
        } else if r.wantMic && r.micBuffers == 0 {
            warnings.append("с микрофона не пришло ни звука")
        }
        if !mixed {
            do { try fm.moveItem(at: r.mp4, to: dst) }
            catch { throw RecError(code: "save", message: "cannot save to \(dst.path): \(error.localizedDescription)") }
        }
        out["file"] = dst.path
        out["mixed"] = mixed
        out["warning"] = warnings.isEmpty ? nil : warnings.joined(separator: "; ")
    }

    private func get(_ p: [String: Any]) throws -> Recording {
        let id = (p["recId"] as? String) ?? (recs.count == 1 ? recs.keys.first! : "")
        guard let r = recs[id] else { throw RecError(code: "no_recording", message: "no such recording: \(id.isEmpty ? "(pass recId)" : id)") }
        return r
    }

    private func mark(_ p: [String: Any]) throws -> [String: Any] {
        let r = try get(p)
        var extra: [String: Any] = [:]
        for (k, v) in p where k != "recId" && k != "label" { extra[k] = v }
        let t = r.addMark((p["label"] as? String) ?? "", extra: extra)
        return ["ok": true, "recId": r.id, "t": (t * 1000).rounded() / 1000]
    }

    private func status() -> [String: Any] {
        let list: [[String: Any]] = recs.values.map { r in
            let size = (try? FileManager.default.attributesOfItem(atPath: r.mp4.path)[.size] as? Int) ?? 0
            var d: [String: Any] = ["recId": r.id, "elapsedSec": Int(Date().timeIntervalSince(r.startedWall)), "saving": r.saveDir != nil,
                "frames": r.frames, "audioBuffers": r.audioBuffers, "micBuffers": r.micBuffers, "mic": r.wantMic, "marks": r.marksSnapshot().count,
                "bytes": size, "window": r.windowTitle, "app": r.appName]
            if let f = r.failure { d["error"] = f }
            return d
        }
        return ["ok": true, "permission": CGPreflightScreenCaptureAccess(), "recordings": list]
    }

    private func stop(_ p: [String: Any]) async throws -> [String: Any] {
        let r = try get(p)
        await r.finalize()
        recs[r.id] = nil
        guard r.frames > 0 else {
            try? FileManager.default.removeItem(at: r.mp4)
            throw RecError(code: "no_frames", message: "no frames were captured (window minimized or covered by a fullscreen Space?)" + (r.failure.map { " — \($0)" } ?? ""))
        }

        // steps = marks + bridge events (click/type/key/navigate…) logged by the server
        var steps = r.marksSnapshot()
        if let text = try? String(contentsOf: r.eventsURL, encoding: .utf8) {
            var ends: [String: Double] = [:]
            var evs: [[String: Any]] = []
            for line in text.split(separator: "\n") {
                guard let o = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { continue }
                if let e = o["end"] as? Double, let id = o["id"] as? String { ends[id] = e } else { evs.append(o) }
            }
            for var e in evs {
                guard let ms = e["at"] as? Double else { continue }
                var s: [String: Any] = e
                s["t"] = ((ms / 1000 - r.firstEpoch) * 1000).rounded() / 1000
                s.removeValue(forKey: "at")
                if let id = e["id"] as? String, let endMs = ends[id] { s["end"] = ((endMs / 1000 - r.firstEpoch) * 1000).rounded() / 1000 }
                e = s
                if (e["t"] as! Double) >= -1 { steps.append(e) }
            }
            try? FileManager.default.removeItem(at: r.eventsURL)
        }
        steps.sort { (($0["t"] as? Double) ?? 0) < (($1["t"] as? Double) ?? 0) }
        var out: [String: Any] = ["ok": true, "recId": r.id, "file": r.mp4.path, "durationSec": (r.durationSec * 100).rounded() / 100,
            "frames": r.frames, "audioBuffers": r.audioBuffers, "micBuffers": r.micBuffers, "mic": r.wantMic, "steps": steps,
            "window": ["title": r.windowTitle, "app": r.appName], "size": ["w": r.size.w, "h": r.size.h], "fps": r.fps]
        if let f = r.failure { out["warning"] = f }
        if let n = r.note { out["micNote"] = n }
        if let dir = r.saveDir { try await save(r, into: dir, &out) }
        return out
    }
}
