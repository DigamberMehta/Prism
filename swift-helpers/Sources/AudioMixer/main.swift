import AVFAudio
import AudioToolbox
import CoreAudio
import Foundation

// MARK: - CLI Configuration

enum CaptureMode: String {
    case mixed
    case system
    case mic
}

struct Config {
    var outputPath: String = ""
    var mode: CaptureMode = .mixed
    var sampleRate: Double = 16000
    var checkPermissionsOnly: Bool = false
    var durationSeconds: Double? = nil
    var excludeSelf: Bool = true
    var streamPCM: Bool = false
}

func parseArgs() -> Config {
    var config = Config()
    let args = Array(CommandLine.arguments.dropFirst())
    var i = 0
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--mode":
            if i + 1 < args.count, let m = CaptureMode(rawValue: args[i + 1].lowercased()) {
                config.mode = m
                i += 1
            } else {
                logError("Invalid --mode value. Use mixed, system, or mic.")
                exit(1)
            }
        case "--sample-rate":
            if i + 1 < args.count, let sr = Double(args[i + 1]), sr >= 8000, sr <= 48000 {
                config.sampleRate = sr
                i += 1
            } else {
                logError("Invalid --sample-rate value (expected 8000...48000).")
                exit(1)
            }
        case "--duration":
            if i + 1 < args.count, let d = Double(args[i + 1]), d > 0 {
                config.durationSeconds = d
                i += 1
            } else {
                logError("Invalid --duration value.")
                exit(1)
            }
        case "--check-permissions":
            config.checkPermissionsOnly = true
        case "--stream-pcm":
            config.streamPCM = true
        case "--include-self":
            config.excludeSelf = false
        case "--help", "-h":
            logError("Usage: AudioMixer [<output.wav> | --stream-pcm] [--mode mixed|system|mic] [--sample-rate 16000] [--duration seconds] [--check-permissions]")
            exit(0)
        default:
            if config.outputPath.isEmpty && !arg.hasPrefix("-") {
                config.outputPath = arg
            } else {
                logError("Unknown argument: \(arg)")
                exit(1)
            }
        }
        i += 1
    }
    return config
}

// MARK: - Logging & JSON helpers

func logError(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}

func emitStdout(_ message: String) {
    FileHandle.standardOutput.write(Data((message + "\n").utf8))
    fflush(stdout)
}

func jsonString(_ dict: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
          let str = String(data: data, encoding: .utf8) else {
        return "{}"
    }
    return str
}

// MARK: - Thread-safe Float Sample Queue

final class FloatSampleQueue {
    private var buffer: [Float] = []
    private var readIndex: Int = 0
    private let lock = NSLock()
    private(set) var totalReceived: Int = 0
    private(set) var nonZeroReceived: Int = 0
    private(set) var peakAbs: Float = 0.0

    func push(_ samples: UnsafeBufferPointer<Float>) {
        guard !samples.isEmpty else { return }
        var localNonZero = 0
        var localPeak: Float = 0.0
        for s in samples {
            let a = abs(s)
            if a > 1e-7 { localNonZero += 1 }
            if a > localPeak { localPeak = a }
        }
        lock.lock()
        buffer.append(contentsOf: samples)
        totalReceived += samples.count
        nonZeroReceived += localNonZero
        if localPeak > peakAbs { peakAbs = localPeak }
        lock.unlock()
    }

    func push(_ samples: [Float]) {
        samples.withUnsafeBufferPointer { push($0) }
    }

    var count: Int {
        lock.lock()
        let c = buffer.count - readIndex
        lock.unlock()
        return c
    }

    func pop(maxCount: Int) -> [Float] {
        guard maxCount > 0 else { return [] }
        lock.lock()
        let available = buffer.count - readIndex
        let n = min(available, maxCount)
        if n <= 0 {
            lock.unlock()
            return []
        }
        let slice = Array(buffer[readIndex..<(readIndex + n)])
        readIndex += n
        if readIndex == buffer.count {
            buffer.removeAll(keepingCapacity: true)
            readIndex = 0
        } else if readIndex > 16384 && readIndex > buffer.count / 2 {
            buffer.removeFirst(readIndex)
            readIndex = 0
        }
        lock.unlock()
        return slice
    }

    func stats() -> (total: Int, nonZero: Int, peak: Float) {
        lock.lock()
        let s = (totalReceived, nonZeroReceived, peakAbs)
        lock.unlock()
        return s
    }
}

// MARK: - Resampler & Mono Downmixer

/// Lightweight streaming linear resampler for real-time Float32 mono audio.
/// Avoids AVAudioConverter state pitfalls across arbitrary Core Audio IOProc buffer sizes.
final class LinearResampler {
    private let ratio: Double // inputRate / outputRate
    private var position: Double = 0.0
    private var lastSample: Float = 0.0
    private var hasLast: Bool = false

    init(inputRate: Double, outputRate: Double) {
        self.ratio = inputRate / outputRate
    }

    func process(monoInput: [Float]) -> [Float] {
        guard !monoInput.isEmpty else { return [] }
        if abs(ratio - 1.0) < 1e-6 {
            return monoInput
        }

        // Fast averaging + linear interpolation works cleanly for speech (48kHz -> 16kHz)
        let estimatedOut = Int(Double(monoInput.count) / ratio) + 4
        var output: [Float] = []
        output.reserveCapacity(estimatedOut)

        let count = monoInput.count
        var pos = position
        let prev = hasLast ? lastSample : monoInput[0]

        while pos < Double(count) {
            let idx = Int(floor(pos))
            let frac = Float(pos - Double(idx))
            let s0: Float
            let s1: Float
            if idx < 0 {
                s0 = prev
                s1 = monoInput[0]
            } else if idx + 1 < count {
                s0 = monoInput[idx]
                s1 = monoInput[idx + 1]
            } else {
                s0 = monoInput[count - 1]
                s1 = monoInput[count - 1]
            }

            if ratio > 1.5 {
                // Box-filter anti-aliasing window around pos for cleaner downsampling
                let halfWin = Int(floor(ratio * 0.5))
                var sum: Float = 0.0
                var wCount = 0
                let start = max(0, idx - halfWin)
                let end = min(count - 1, idx + halfWin)
                if start <= end {
                    for k in start...end {
                        sum += monoInput[k]
                        wCount += 1
                    }
                    output.append(sum / Float(wCount))
                } else {
                    output.append(s0 + (s1 - s0) * frac)
                }
            } else {
                output.append(s0 + (s1 - s0) * frac)
            }
            pos += ratio
        }

        position = pos - Double(count)
        lastSample = monoInput[count - 1]
        hasLast = true
        return output
    }
}

// MARK: - Seekable 16-bit Mono PCM WAV Writer

final class WavFileWriter {
    private let url: URL
    private let sampleRate: UInt32
    private var fileHandle: FileHandle?
    private(set) var dataByteCount: UInt32 = 0
    private var isClosed: Bool = false
    private let lock = NSLock()

    init(path: String, sampleRate: Double) throws {
        self.url = URL(fileURLWithPath: path)
        self.sampleRate = UInt32(sampleRate.rounded())

        let dir = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: url.path, contents: nil)
        let fh = try FileHandle(forWritingTo: url)
        self.fileHandle = fh

        // Write 44-byte RIFF header placeholder (patched with real sizes on close)
        try fh.write(contentsOf: makeHeader(dataSize: 0))
    }

    func append(samples: [Float]) {
        guard !samples.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        guard !isClosed, let fh = fileHandle else { return }

        var pcm = [Int16](repeating: 0, count: samples.count)
        for i in 0..<samples.count {
            // Clamp with soft limit to prevent harsh integer wraparound
            let clamped = max(-1.0, min(1.0, samples[i]))
            pcm[i] = Int16(clamped * Float(Int16.max))
        }

        let data = pcm.withUnsafeBufferPointer { Data(buffer: $0) }
        do {
            try fh.write(contentsOf: data)
            let added = UInt32(data.count)
            if UInt64(dataByteCount) + UInt64(added) <= UInt64(UInt32.max - 36) {
                dataByteCount += added
            }
        } catch {
            logError("WAV write error: \(error)")
        }
    }

    func close() {
        lock.lock()
        defer { lock.unlock() }
        guard !isClosed, let fh = fileHandle else { return }
        isClosed = true

        do {
            try fh.seek(toOffset: 0)
            try fh.write(contentsOf: makeHeader(dataSize: dataByteCount))
            try fh.synchronize()
            try fh.close()
        } catch {
            logError("WAV finalize error: \(error)")
        }
        fileHandle = nil
    }

    private func makeHeader(dataSize: UInt32) -> Data {
        var header = Data()
        header.reserveCapacity(44)
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let byteRate: UInt32 = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign: UInt16 = channels * (bitsPerSample / 8)
        let riffChunkSize: UInt32 = 36 + dataSize

        func appendU32(_ v: UInt32) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { header.append(contentsOf: $0) }
        }
        func appendU16(_ v: UInt16) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { header.append(contentsOf: $0) }
        }

        header.append(contentsOf: Array("RIFF".utf8))
        appendU32(riffChunkSize)
        header.append(contentsOf: Array("WAVE".utf8))
        header.append(contentsOf: Array("fmt ".utf8))
        appendU32(16) // PCM fmt chunk size
        appendU16(1)  // AudioFormat = 1 (PCM)
        appendU16(channels)
        appendU32(sampleRate)
        appendU32(byteRate)
        appendU16(blockAlign)
        appendU16(bitsPerSample)
        header.append(contentsOf: Array("data".utf8))
        appendU32(dataSize)
        return header
    }

    deinit {
        close()
    }
}

// MARK: - Core Audio Helpers

func getDefaultDeviceInfo(isInput: Bool) -> (id: AudioObjectID, uid: String, name: String)? {
    var address = AudioObjectPropertyAddress(
        mSelector: isInput ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var deviceID = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    let status = AudioObjectGetPropertyData(
        AudioObjectID(kAudioObjectSystemObject),
        &address,
        0,
        nil,
        &size,
        &deviceID
    )
    guard status == noErr, deviceID != kAudioObjectUnknown else { return nil }

    var uidAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyDeviceUID,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var uidRef: Unmanaged<CFString>?
    var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let uidStatus = AudioObjectGetPropertyData(deviceID, &uidAddr, 0, nil, &uidSize, &uidRef)
    let uid = (uidStatus == noErr ? (uidRef?.takeRetainedValue() as String?) : nil) ?? ""

    var nameAddr = AudioObjectPropertyAddress(
        mSelector: kAudioObjectPropertyName,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var nameRef: Unmanaged<CFString>?
    var nameSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let nameStatus = AudioObjectGetPropertyData(deviceID, &nameAddr, 0, nil, &nameSize, &nameRef)
    let name = (nameStatus == noErr ? (nameRef?.takeRetainedValue() as String?) : nil) ?? "Unknown"

    return (deviceID, uid, name)
}

func translatePIDToProcessObject(_ pid: pid_t) -> AudioObjectID? {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var targetPID = pid
    var objectID = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    let status = AudioObjectGetPropertyData(
        AudioObjectID(kAudioObjectSystemObject),
        &address,
        UInt32(MemoryLayout<pid_t>.size),
        &targetPID,
        &size,
        &objectID
    )
    guard status == noErr, objectID != kAudioObjectUnknown else { return nil }
    return objectID
}

// MARK: - System Audio Capture (Core Audio Process Taps, macOS 14.2+)

final class SystemAudioTapCapture {
    private var tapID: AudioObjectID = kAudioObjectUnknown
    private var aggregateDeviceID: AudioObjectID = kAudioObjectUnknown
    private var ioProcID: AudioDeviceIOProcID?
    private let callbackQueue = DispatchQueue(label: "com.cass.audiomixer.systemtap", qos: .userInteractive)
    private let outputQueue: FloatSampleQueue
    private let targetSampleRate: Double
    private var tapFormat: AudioStreamBasicDescription?
    private var resampler: LinearResampler?
    private(set) var outputDeviceName: String = "Unknown"
    private var loggedFirstBuffer = false

    init(outputQueue: FloatSampleQueue, targetSampleRate: Double) {
        self.outputQueue = outputQueue
        self.targetSampleRate = targetSampleRate
    }

    func start(excludeSelf: Bool) throws {
        guard let outDevice = getDefaultDeviceInfo(isInput: false), !outDevice.uid.isEmpty else {
            throw NSError(domain: "AudioMixer", code: 10, userInfo: [NSLocalizedDescriptionKey: "No default output audio device found"])
        }
        self.outputDeviceName = outDevice.name

        var excluded: [AudioObjectID] = []
        if excludeSelf, let selfObj = translatePIDToProcessObject(getpid()) {
            excluded.append(selfObj)
        }

        let description = CATapDescription(stereoGlobalTapButExcludeProcesses: excluded)
        description.uuid = UUID()
        description.name = "CassSystemAudioTap"
        description.isPrivate = true
        description.muteBehavior = .unmuted

        var localTapID = AudioObjectID(kAudioObjectUnknown)
        let tapStatus = AudioHardwareCreateProcessTap(description, &localTapID)
        guard tapStatus == noErr, localTapID != kAudioObjectUnknown else {
            throw NSError(domain: "AudioMixer", code: Int(tapStatus), userInfo: [NSLocalizedDescriptionKey: "AudioHardwareCreateProcessTap failed with OSStatus \(tapStatus)"])
        }
        self.tapID = localTapID

        // Read the actual stream format emitted by the tap
        var fmtAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var asbd = AudioStreamBasicDescription()
        var fmtSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        let fmtStatus = AudioObjectGetPropertyData(tapID, &fmtAddr, 0, nil, &fmtSize, &asbd)
        guard fmtStatus == noErr, asbd.mSampleRate > 0 else {
            stop()
            throw NSError(domain: "AudioMixer", code: Int(fmtStatus), userInfo: [NSLocalizedDescriptionKey: "Failed to read kAudioTapPropertyFormat (OSStatus \(fmtStatus))"])
        }
        self.tapFormat = asbd
        self.resampler = LinearResampler(inputRate: asbd.mSampleRate, outputRate: targetSampleRate)
        logError("[SystemTap] Format: \(asbd.mSampleRate)Hz, \(asbd.mChannelsPerFrame)ch, \(asbd.mBitsPerChannel)bit, flags=\(asbd.mFormatFlags), output=\(outDevice.name)")

        let aggDescription: [String: Any] = [
            kAudioAggregateDeviceNameKey: "CassSystemAudioAggregate",
            kAudioAggregateDeviceUIDKey: "com.cass.audiomixer.aggregate.\(UUID().uuidString)",
            kAudioAggregateDeviceMainSubDeviceKey: outDevice.uid,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [
                [
                    kAudioSubDeviceUIDKey: outDevice.uid,
                    kAudioSubDeviceDriftCompensationKey: 0
                ]
            ],
            kAudioAggregateDeviceTapListKey: [
                [
                    kAudioSubTapUIDKey: description.uuid.uuidString,
                    kAudioSubTapDriftCompensationKey: 1
                ]
            ]
        ]

        var localAggID = AudioObjectID(kAudioObjectUnknown)
        let aggStatus = AudioHardwareCreateAggregateDevice(aggDescription as CFDictionary, &localAggID)
        guard aggStatus == noErr, localAggID != kAudioObjectUnknown else {
            stop()
            throw NSError(domain: "AudioMixer", code: Int(aggStatus), userInfo: [NSLocalizedDescriptionKey: "AudioHardwareCreateAggregateDevice failed with OSStatus \(aggStatus)"])
        }
        self.aggregateDeviceID = localAggID

        var localIOProcID: AudioDeviceIOProcID?
        let procStatus = AudioDeviceCreateIOProcIDWithBlock(&localIOProcID, aggregateDeviceID, callbackQueue) { [weak self] _, inInputData, _, _, _ in
            self?.handleInput(inInputData)
        }
        guard procStatus == noErr, let createdProcID = localIOProcID else {
            stop()
            throw NSError(domain: "AudioMixer", code: Int(procStatus), userInfo: [NSLocalizedDescriptionKey: "AudioDeviceCreateIOProcIDWithBlock failed with OSStatus \(procStatus)"])
        }
        self.ioProcID = createdProcID

        let startStatus = AudioDeviceStart(aggregateDeviceID, createdProcID)
        guard startStatus == noErr else {
            stop()
            throw NSError(domain: "AudioMixer", code: Int(startStatus), userInfo: [NSLocalizedDescriptionKey: "AudioDeviceStart failed with OSStatus \(startStatus)"])
        }
    }

    private func handleInput(_ inputData: UnsafePointer<AudioBufferList>) {
        guard let asbd = tapFormat, let resampler = resampler else { return }

        let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inputData))
        guard !abl.isEmpty else { return }

        if !loggedFirstBuffer {
            loggedFirstBuffer = true
            let b0 = abl[0]
            logError("[SystemTap] First buffer: buffers=\(abl.count), ch=\(b0.mNumberChannels), bytes=\(b0.mDataByteSize)")
        }

        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0

        var mono: [Float] = []

        if isFloat {
            if isNonInterleaved {
                // Separate buffer per channel
                let first = abl[0]
                let frameCount = Int(first.mDataByteSize) / MemoryLayout<Float>.size
                guard frameCount > 0 else { return }
                mono = [Float](repeating: 0, count: frameCount)
                var validChannels = 0
                for buf in abl {
                    guard let ptr = buf.mData else { continue }
                    let chFrames = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
                    let n = min(frameCount, chFrames)
                    let samples = ptr.bindMemory(to: Float.self, capacity: n)
                    for i in 0..<n {
                        mono[i] += samples[i]
                    }
                    validChannels += 1
                }
                if validChannels > 1 {
                    let inv = 1.0 / Float(validChannels)
                    for i in 0..<frameCount { mono[i] *= inv }
                }
            } else {
                // Interleaved channels in buffer 0
                let buf = abl[0]
                guard let ptr = buf.mData else { return }
                let channels = max(1, Int(buf.mNumberChannels))
                let totalFloats = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
                let frameCount = totalFloats / channels
                guard frameCount > 0 else { return }
                let samples = ptr.bindMemory(to: Float.self, capacity: totalFloats)
                mono.reserveCapacity(frameCount)
                let inv = 1.0 / Float(channels)
                for f in 0..<frameCount {
                    var sum: Float = 0
                    let base = f * channels
                    for c in 0..<channels {
                        sum += samples[base + c]
                    }
                    mono.append(sum * inv)
                }
            }
        } else if asbd.mBitsPerChannel == 16 {
            // Fallback for Int16 PCM streams
            let buf = abl[0]
            guard let ptr = buf.mData else { return }
            let channels = max(1, Int(buf.mNumberChannels))
            let totalSamples = Int(buf.mDataByteSize) / MemoryLayout<Int16>.size
            let frameCount = totalSamples / channels
            guard frameCount > 0 else { return }
            let samples = ptr.bindMemory(to: Int16.self, capacity: totalSamples)
            mono.reserveCapacity(frameCount)
            let scale = 1.0 / (Float(Int16.max) * Float(channels))
            for f in 0..<frameCount {
                var sum: Float = 0
                let base = f * channels
                for c in 0..<channels {
                    sum += Float(samples[base + c])
                }
                mono.append(sum * scale)
            }
        }

        if !mono.isEmpty {
            let resampled = resampler.process(monoInput: mono)
            outputQueue.push(resampled)
        }
    }

    func stop() {
        if let proc = ioProcID, aggregateDeviceID != kAudioObjectUnknown {
            AudioDeviceStop(aggregateDeviceID, proc)
            AudioDeviceDestroyIOProcID(aggregateDeviceID, proc)
            ioProcID = nil
        }
        if aggregateDeviceID != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(aggregateDeviceID)
            aggregateDeviceID = kAudioObjectUnknown
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = kAudioObjectUnknown
        }
    }

    deinit {
        stop()
    }
}

// MARK: - Microphone Capture (AVAudioEngine using macOS Default Input Device)

final class MicrophoneCapture {
    private let engine = AVAudioEngine()
    private let outputQueue: FloatSampleQueue
    private let targetSampleRate: Double
    private var resampler: LinearResampler?
    private(set) var inputDeviceName: String = "Unknown"
    private var tapInstalled = false

    init(outputQueue: FloatSampleQueue, targetSampleRate: Double) {
        self.outputQueue = outputQueue
        self.targetSampleRate = targetSampleRate
    }

    func start() throws {
        if let dev = getDefaultDeviceInfo(isInput: true) {
            self.inputDeviceName = dev.name
        }

        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw NSError(domain: "AudioMixer", code: 20, userInfo: [NSLocalizedDescriptionKey: "Invalid microphone input format (rate=\(format.sampleRate), ch=\(format.channelCount))"])
        }

        self.resampler = LinearResampler(inputRate: format.sampleRate, outputRate: targetSampleRate)
        logError("[Mic] Format: \(format.sampleRate)Hz, \(format.channelCount)ch, device=\(inputDeviceName)")

        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            self?.handleBuffer(buffer)
        }
        tapInstalled = true

        engine.prepare()
        try engine.start()
    }

    private func handleBuffer(_ buffer: AVAudioPCMBuffer) {
        guard let resampler = resampler,
              let channelData = buffer.floatChannelData else { return }
        let frameCount = Int(buffer.frameLength)
        let channels = Int(buffer.format.channelCount)
        guard frameCount > 0, channels > 0 else { return }

        var mono = [Float](repeating: 0, count: frameCount)
        let inv = 1.0 / Float(channels)
        for c in 0..<channels {
            let ptr = channelData[c]
            for i in 0..<frameCount {
                mono[i] += ptr[i]
            }
        }
        if channels > 1 {
            for i in 0..<frameCount { mono[i] *= inv }
        }

        let resampled = resampler.process(monoInput: mono)
        outputQueue.push(resampled)
    }

    func stop() {
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        if engine.isRunning {
            engine.stop()
        }
    }

    deinit {
        stop()
    }
}

// MARK: - Permission Check Helper

func microphonePermissionString() -> String {
    switch AVAudioApplication.shared.recordPermission {
    case .granted: return "granted"
    case .denied: return "denied"
    case .undetermined: return "undetermined"
    @unknown default: return "unknown"
    }
}

func ensureMicrophonePermissionIfNeeded() -> String {
    let status = AVAudioApplication.shared.recordPermission
    if status != .undetermined {
        return microphonePermissionString()
    }
    let sem = DispatchSemaphore(value: 0)
    AVAudioApplication.requestRecordPermission { _ in
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 15.0)
    return microphonePermissionString()
}

// MARK: - Main Controller

final class AudioMixerApp {
    private let config: Config
    private var writer: WavFileWriter?
    private let micQueue = FloatSampleQueue()
    private let sysQueue = FloatSampleQueue()
    private var micCapture: MicrophoneCapture?
    private var sysCapture: SystemAudioTapCapture?
    private var micActive = false
    private var sysActive = false
    private var flushTimer: DispatchSourceTimer?
    private let writerQueue = DispatchQueue(label: "com.cass.audiomixer.writer")
    private var shuttingDown = false
    private let shutdownSemaphore = DispatchSemaphore(value: 0)
    private var sigTermSource: DispatchSourceSignal?
    private var sigIntSource: DispatchSourceSignal?
    private var streamedBytes: UInt64 = 0
    private var stdoutBroken: Bool = false
    private var lastLevelEmitAt: Double = 0

    init(config: Config) {
        self.config = config
    }

    private func emitControl(_ message: String) {
        // In --stream-pcm mode, stdout is strictly raw binary PCM16 bytes.
        // Emit READY / STOPPED JSON status lines on stderr instead.
        if config.streamPCM {
            logError(message)
        } else {
            emitStdout(message)
        }
    }

    private func writeOutputSamples(_ samples: [Float]) {
        guard !samples.isEmpty else { return }
        if config.streamPCM {
            guard !stdoutBroken else { return }
            var pcm = [Int16](repeating: 0, count: samples.count)
            for i in 0..<samples.count {
                let clamped = max(-1.0, min(1.0, samples[i]))
                pcm[i] = Int16(clamped * Float(Int16.max))
            }
            let data = pcm.withUnsafeBufferPointer { Data(buffer: $0) }
            do {
                try FileHandle.standardOutput.write(contentsOf: data)
                streamedBytes += UInt64(data.count)
            } catch {
                stdoutBroken = true
                logError("[AudioMixer] stdout closed: \(error.localizedDescription)")
                requestShutdown(reason: "stdout:broken")
            }
        } else {
            writer?.append(samples: samples)
        }
    }

    func run() -> Int32 {
        if config.checkPermissionsOnly {
            let defIn = getDefaultDeviceInfo(isInput: true)?.name ?? "none"
            let defOut = getDefaultDeviceInfo(isInput: false)?.name ?? "none"
            emitStdout(jsonString([
                "micPermission": microphonePermissionString(),
                "defaultInput": defIn,
                "defaultOutput": defOut
            ]))
            return 0
        }

        if config.streamPCM {
            // Avoid crashing with SIGPIPE if parent closes stdout pipe abruptly
            signal(SIGPIPE, SIG_IGN)
        } else {
            if config.outputPath.isEmpty {
                logError("ERROR: Missing output WAV file path (or pass --stream-pcm).")
                return 1
            }

            do {
                writer = try WavFileWriter(path: config.outputPath, sampleRate: config.sampleRate)
            } catch {
                logError("ERROR: Failed to open WAV file at \(config.outputPath): \(error)")
                return 1
            }
        }

        var micPerm = microphonePermissionString()
        let wantMic = (config.mode == .mixed || config.mode == .mic)
        let wantSys = (config.mode == .mixed || config.mode == .system)

        // 1. Start Microphone capture if requested
        if wantMic {
            micPerm = ensureMicrophonePermissionIfNeeded()
            if micPerm == "granted" || micPerm == "undetermined" {
                let mic = MicrophoneCapture(outputQueue: micQueue, targetSampleRate: config.sampleRate)
                do {
                    try mic.start()
                    micCapture = mic
                    micActive = true
                } catch {
                    logError("[Mic] WARNING: Failed to start microphone capture: \(error.localizedDescription)")
                }
            } else {
                logError("[Mic] WARNING: Microphone permission is \(micPerm). Grant permission in System Settings > Privacy & Security > Microphone.")
            }
        }

        // 2. Start System Audio Tap capture if requested
        if wantSys {
            let sys = SystemAudioTapCapture(outputQueue: sysQueue, targetSampleRate: config.sampleRate)
            do {
                try sys.start(excludeSelf: config.excludeSelf)
                sysCapture = sys
                sysActive = true
            } catch {
                logError("[SystemTap] WARNING: Failed to start system audio tap: \(error.localizedDescription)")
            }
        }

        guard micActive || sysActive else {
            writer?.close()
            if !config.streamPCM && !config.outputPath.isEmpty {
                try? FileManager.default.removeItem(atPath: config.outputPath)
            }
            logError("ERROR: Neither microphone nor system audio capture could be started (micPermission=\(micPerm)).")
            return 2
        }

        let effectiveMode: String
        if micActive && sysActive {
            effectiveMode = "mixed"
        } else if sysActive {
            effectiveMode = "system-only"
        } else {
            effectiveMode = "microphone-only"
        }

        // 3. Start periodic mixer & writer/streamer timer (~100ms chunks for PCM stream, 40ms for WAV)
        let intervalMs = config.streamPCM ? 80 : 40
        let timer = DispatchSource.makeTimerSource(queue: writerQueue)
        timer.schedule(deadline: .now() + .milliseconds(intervalMs), repeating: .milliseconds(intervalMs))
        timer.setEventHandler { [weak self] in
            self?.flushMix(drainAll: false)
        }
        timer.resume()
        flushTimer = timer

        // 4. Signal handling (SIGTERM, SIGINT)
        signal(SIGTERM, SIG_IGN)
        signal(SIGINT, SIG_IGN)

        let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global(qos: .userInitiated))
        termSrc.setEventHandler { [weak self] in self?.requestShutdown(reason: "SIGTERM") }
        termSrc.resume()
        sigTermSource = termSrc

        let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global(qos: .userInitiated))
        intSrc.setEventHandler { [weak self] in self?.requestShutdown(reason: "SIGINT") }
        intSrc.resume()
        sigIntSource = intSrc

        // 5. Stdin listener ("q" or EOF stops gracefully)
        DispatchQueue.global(qos: .utility).async { [weak self] in
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if trimmed == "q" || trimmed == "quit" || trimmed == "stop" {
                    self?.requestShutdown(reason: "stdin:\(trimmed)")
                    return
                }
            }
            // EOF on stdin (parent closed pipe or exited)
            self?.requestShutdown(reason: "stdin:EOF")
        }

        // Optional duration limit (useful for CLI tests)
        if let duration = config.durationSeconds {
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + duration) { [weak self] in
                self?.requestShutdown(reason: "duration")
            }
        }

        // Notify parent process we are live and recording
        emitControl("READY " + jsonString([
            "mode": effectiveMode,
            "streamPCM": config.streamPCM,
            "micActive": micActive,
            "systemActive": sysActive,
            "micPermission": micPerm,
            "micDevice": micCapture?.inputDeviceName ?? "",
            "outputDevice": sysCapture?.outputDeviceName ?? "",
            "sampleRate": Int(config.sampleRate),
            "outputPath": config.outputPath
        ]))

        // Block until graceful shutdown completes
        shutdownSemaphore.wait()
        return 0
    }

    private func flushMix(drainAll: Bool) {
        if !config.streamPCM && writer == nil { return }

        if micActive && sysActive {
            let maxChunk = 4096
            while true {
                let mCount = micQueue.count
                let sCount = sysQueue.count
                if drainAll {
                    let n = max(mCount, sCount)
                    if n == 0 { break }
                    let take = min(n, maxChunk)
                    let m = micQueue.pop(maxCount: take)
                    let s = sysQueue.pop(maxCount: take)
                    writeOutputSamples(mixBuffers(m, s))
                } else {
                    let common = min(mCount, sCount)
                    if common > 0 {
                        let take = min(common, maxChunk)
                        let m = micQueue.pop(maxCount: take)
                        let s = sysQueue.pop(maxCount: take)
                        writeOutputSamples(mixBuffers(m, s))
                    } else if mCount > Int(config.sampleRate * 0.25) {
                        // System tap is lagging / paused — drain mic to avoid unbounded delay
                        writeOutputSamples(micQueue.pop(maxCount: min(mCount, maxChunk)))
                    } else if sCount > Int(config.sampleRate * 0.25) {
                        // Mic is lagging / paused — drain system audio
                        writeOutputSamples(sysQueue.pop(maxCount: min(sCount, maxChunk)))
                    } else {
                        break
                    }
                }
            }
        } else if micActive {
            while micQueue.count > 0 {
                writeOutputSamples(micQueue.pop(maxCount: 4096))
            }
        } else if sysActive {
            while sysQueue.count > 0 {
                writeOutputSamples(sysQueue.pop(maxCount: 4096))
            }
        }

        if config.streamPCM {
            let now = Date().timeIntervalSince1970
            if now - lastLevelEmitAt >= 0.8 {
                lastLevelEmitAt = now
                let m = micQueue.stats()
                let s = sysQueue.stats()
                emitControl("LEVEL " + jsonString([
                    "micActive": micActive,
                    "sysActive": sysActive,
                    "micPeak": Double(m.peak),
                    "sysPeak": Double(s.peak),
                    "micNonZero": m.nonZero,
                    "sysNonZero": s.nonZero,
                    "micSamples": m.total,
                    "sysSamples": s.total
                ]))
            }
        }
    }

    private func mixBuffers(_ a: [Float], _ b: [Float]) -> [Float] {
        let n = max(a.count, b.count)
        var out = [Float](repeating: 0, count: n)
        for i in 0..<n {
            let va = i < a.count ? a[i] : 0
            let vb = i < b.count ? b[i] : 0
            // Soft clipping prevents harsh distortion when both talk loudly
            let sum = va + vb
            if sum > 1.0 {
                out[i] = 1.0
            } else if sum < -1.0 {
                out[i] = -1.0
            } else {
                out[i] = sum
            }
        }
        return out
    }

    private func requestShutdown(reason: String) {
        writerQueue.async { [weak self] in
            guard let self = self, !self.shuttingDown else { return }
            self.shuttingDown = true

            logError("[AudioMixer] Stopping (\(reason))...")
            self.flushTimer?.cancel()
            self.flushTimer = nil

            self.micCapture?.stop()
            self.sysCapture?.stop()

            self.flushMix(drainAll: true)
            self.writer?.close()

            let micStats = self.micQueue.stats()
            let sysStats = self.sysQueue.stats()
            let bytes = self.config.streamPCM ? self.streamedBytes : UInt64(self.writer?.dataByteCount ?? 0)

            // Surface the classic macOS Core Audio Tap silent-permission trap explicitly
            if self.sysActive && sysStats.total > 0 && sysStats.nonZero == 0 {
                logError("[SystemTap] WARNING: System audio tap delivered \(sysStats.total) frames of exact silence (all 0.0). Either nothing was playing or System Audio Recording permission is denied in System Settings > Privacy & Security > Screen & System Audio Recording.")
            }

            self.emitControl("STOPPED " + jsonString([
                "reason": reason,
                "dataBytes": Int(bytes),
                "micSamples": micStats.total,
                "micNonZero": micStats.nonZero,
                "micPeak": Double(micStats.peak),
                "sysSamples": sysStats.total,
                "sysNonZero": sysStats.nonZero,
                "sysPeak": Double(sysStats.peak)
            ]))

            self.shutdownSemaphore.signal()
        }
    }
}

let config = parseArgs()
let app = AudioMixerApp(config: config)
exit(app.run())
