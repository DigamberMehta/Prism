// swift-tools-version: 5.9
import Foundation
import PackageDescription

let packageDir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().path
let infoPlistPath = "\(packageDir)/Info.plist"

let package = Package(
    name: "AudioMixer",
    platforms: [
        .macOS("14.2")
    ],
    targets: [
        .executableTarget(
            name: "AudioMixer",
            path: "Sources/AudioMixer",
            linkerSettings: [
                .linkedFramework("CoreAudio"),
                .linkedFramework("AudioToolbox"),
                .linkedFramework("AVFAudio"),
                .linkedFramework("Foundation"),
                // Embed Info.plist into the CLI binary so macOS TCC can read NSAudioCaptureUsageDescription & NSMicrophoneUsageDescription
                .unsafeFlags([
                    "-Xlinker", "-sectcreate",
                    "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist",
                    "-Xlinker", infoPlistPath
                ])
            ]
        )
    ]
)
