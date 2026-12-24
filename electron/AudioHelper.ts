import { ChildProcess, spawn } from "child_process";

import { app, systemPreferences } from "electron";
import fs from "node:fs";
import os from "os";
import path from "node:path";

export interface AudioRecording {
  filePath?: string; // Optional - only set when saved to disk for processing
  startTime: number;
  endTime?: number;
  duration?: number;
  audioBuffer?: Buffer; // Keep audio data in memory
  recordingMode?: "mixed" | "system-only" | "microphone-only"; // Track what was recorded
}

export class AudioHelper {
  private isRecording: boolean = false;
  private currentRecording: AudioRecording | null = null;
  private completedRecordings: AudioRecording[] = []; // Store completed recordings in memory
  private ffmpegProcess: ChildProcess | null = null;
  private activeBackend: "swift" | "ffmpeg" | null = null;
  private tempDir: string;
  private pendingAudioForProcessing: boolean = false; // Set when recording is stopped, cleared after AI use

  constructor() {
    // Use a proper temp directory or user data path
    this.tempDir = path.join(app.getPath("userData"), "audio");
    this.ensureTempDir();
    // Also ensure the project audio/ debug folder exists
    this.ensureDebugAudioDir();
  }

  private getDebugAudioDir(): string {
    // Save debug recordings next to the running process (project root in dev, userData in prod)
    if (app.isPackaged) {
      return path.join(app.getPath("userData"), "debug-audio");
    }
    return path.join(process.cwd(), "audio");
  }

  private ensureDebugAudioDir(): void {
    const dir = this.getDebugAudioDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private ensureTempDir(): void {
    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }
  }

  private getSwiftHelperPath(): string {
    if (app.isPackaged) {
      // In packaged app, the helper is bundled in Resources/swift-helpers/AudioMixer
      return path.join(process.resourcesPath, "swift-helpers", "AudioMixer");
    }
    const candidates = [
      path.join(__dirname, "..", "swift-helpers", "AudioMixer"),
      path.join(process.cwd(), "swift-helpers", "AudioMixer"),
      path.join(
        __dirname,
        "..",
        "swift-helpers",
        ".build",
        "release",
        "AudioMixer",
      ),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return candidates[0];
  }

  private resolveFFmpegPath(): string {
    if (process.platform === "darwin") {
      const candidates = [
        "/opt/homebrew/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
        "ffmpeg",
      ];
      for (const candidate of candidates) {
        if (candidate === "ffmpeg" || fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
    return "ffmpeg";
  }

  private async ensureMacMicrophonePermission(): Promise<string> {
    if (process.platform !== "darwin") return "granted";
    try {
      const status = systemPreferences.getMediaAccessStatus("microphone");
      console.log(`macOS microphone permission status: ${status}`);
      if (status === "not-determined") {
        const granted = await systemPreferences.askForMediaAccess("microphone");
        return granted ? "granted" : "denied";
      }
      return status;
    } catch (error) {
      console.warn("Failed to check/request macOS microphone access:", error);
      return "unknown";
    }
  }

  private getMixedRecordingArgs(): string[] {
    const platform = process.platform;

    if (platform === "win32") {
      // Windows - use DirectShow (dshow)
      return [
        "-f",
        "dshow",
        "-i",
        "audio=Stereo Mix", // System audio (loopback)
        "-f",
        "dshow",
        "-i",
        "audio=Microphone", // Microphone
        "-filter_complex",
        "[0:a][1:a]amix=inputs=2:duration=longest:dropout_transition=0[out]",
        "-map",
        "[out]",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-acodec",
        "pcm_s16le",
        "-f",
        "wav",
        "pipe:1",
      ];
    } else {
      // Linux - use PulseAudio
      return [
        "-f",
        "pulse",
        "-i",
        "default",
        "-f",
        "pulse",
        "-i",
        "default",
        "-filter_complex",
        "[0:a][1:a]amix=inputs=2:duration=longest:dropout_transition=0[out]",
        "-map",
        "[out]",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-acodec",
        "pcm_s16le",
        "-f",
        "wav",
        "pipe:1",
      ];
    }
  }

  // Mic-only via FFmpeg avfoundation — works on macOS without screen-recording permission
  private getMicrophoneOnlyArgs(micIndex: number = 0): string[] {
    const platform = process.platform;

    if (platform === "darwin") {
      return [
        "-f",
        "avfoundation",
        "-i",
        `:${micIndex}`, // Detected microphone index, no video device
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-acodec",
        "pcm_s16le",
        "-f",
        "wav",
        "pipe:1",
      ];
    } else if (platform === "win32") {
      return [
        "-f",
        "dshow",
        "-i",
        "audio=Microphone",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-acodec",
        "pcm_s16le",
        "-f",
        "wav",
        "pipe:1",
      ];
    } else {
      return [
        "-f",
        "pulse",
        "-i",
        "default",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-acodec",
        "pcm_s16le",
        "-f",
        "wav",
        "pipe:1",
      ];
    }
  }

  // Returns args to capture a named loopback device on macOS (e.g. BlackHole or Soundflower).
  // deviceIndex is the avfoundation audio device index for the loopback device.
  private getSystemAudioLoopbackArgs(deviceIndex: number): string[] {
    return [
      "-f",
      "avfoundation",
      "-i",
      `:${deviceIndex}`, // audio-only input from the loopback virtual device
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-acodec",
      "pcm_s16le",
      "-f",
      "wav",
      "pipe:1",
    ];
  }

  // Returns args to capture loopback + mic mixed, given device indices.
  private getSystemAudioMixedArgs(
    loopbackIndex: number,
    micIndex: number,
  ): string[] {
    return [
      "-f",
      "avfoundation",
      "-i",
      `:${loopbackIndex}`,
      "-f",
      "avfoundation",
      "-i",
      `:${micIndex}`,
      "-filter_complex",
      "[0:a][1:a]amix=inputs=2:duration=longest:dropout_transition=0[out]",
      "-map",
      "[out]",
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-acodec",
      "pcm_s16le",
      "-f",
      "wav",
      "pipe:1",
    ];
  }

  private getSystemAudioOnlyArgs(): string[] {
    const platform = process.platform;

    if (platform === "win32") {
      return [
        "-f",
        "dshow",
        "-i",
        "audio=Stereo Mix",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-acodec",
        "pcm_s16le",
        "-f",
        "wav",
        "pipe:1",
      ];
    } else {
      // Linux - use PulseAudio monitor source
      return [
        "-f",
        "pulse",
        "-i",
        "default.monitor",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-acodec",
        "pcm_s16le",
        "-f",
        "wav",
        "pipe:1",
      ];
    }
  }

  // Detect available AVFoundation audio devices (loopback and best non-iPhone microphone).
  private async detectAudioDevices(): Promise<{
    loopbackIndex: number | null;
    micIndex: number;
    devices: { index: number; name: string }[];
  }> {
    return new Promise((resolve) => {
      const ffmpegPath = this.resolveFFmpegPath();
      const ffmpeg = spawn(ffmpegPath, [
        "-f",
        "avfoundation",
        "-list_devices",
        "true",
        "-i",
        "",
      ]);

      let settled = false;
      const done = (result: {
        loopbackIndex: number | null;
        micIndex: number;
        devices: { index: number; name: string }[];
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const timer = setTimeout(() => {
        if (!ffmpeg.killed) ffmpeg.kill();
        done({ loopbackIndex: null, micIndex: 0, devices: [] });
      }, 5000);

      let output = "";
      ffmpeg.stderr?.on("data", (d: Buffer) => {
        output += d.toString();
      });

      ffmpeg.on("close", () => {
        const lines = output.split("\n");
        let inAudioSection = false;
        const audioDevices: { index: number; name: string }[] = [];

        for (const line of lines) {
          if (line.includes("AVFoundation audio devices")) {
            inAudioSection = true;
            continue;
          }
          if (inAudioSection) {
            const match = line.match(/\[(\d+)\]\s+(.+)/);
            if (match) {
              audioDevices.push({
                index: parseInt(match[1], 10),
                name: match[2].trim(),
              });
            }
          }
        }

        console.log(
          "Detected audio devices:",
          audioDevices.map((d) => `[${d.index}] ${d.name}`),
        );

        const loopback = audioDevices.find((d) => {
          const n = d.name.toLowerCase();
          return (
            n.includes("blackhole") ||
            n.includes("soundflower") ||
            n.includes("loopback") ||
            n.includes("virtual")
          );
        });

        // Prefer built-in / MacBook / external mic over Continuity iPhone mic
        const preferredMic =
          audioDevices.find((d) => {
            const n = d.name.toLowerCase();
            return (
              n.includes("macbook") ||
              n.includes("built-in mic") ||
              n.includes("external mic")
            );
          }) ||
          audioDevices.find((d) => {
            const n = d.name.toLowerCase();
            return (
              n.includes("microphone") &&
              !n.includes("iphone") &&
              !n.includes("ipad")
            );
          }) ||
          audioDevices[0];

        const micIndex = preferredMic ? preferredMic.index : 0;
        if (loopback) {
          console.log(
            `Found loopback device: [${loopback.index}] ${loopback.name}, mic: [${micIndex}]`,
          );
        } else {
          console.log(
            `No loopback device found; preferred mic: [${micIndex}] ${preferredMic?.name ?? "default"}`,
          );
        }
        done({
          loopbackIndex: loopback ? loopback.index : null,
          micIndex,
          devices: audioDevices,
        });
      });

      ffmpeg.on("error", () => {
        done({ loopbackIndex: null, micIndex: 0, devices: [] });
      });
    });
  }

  public async startRecording(): Promise<{ success: boolean; error?: string }> {
    if (this.isRecording) {
      return { success: false, error: "Recording already in progress" };
    }

    try {
      const timestamp = Date.now();
      this.currentRecording = { startTime: timestamp };

      if (process.platform === "darwin") {
        // Request microphone permission up front via Electron's official macOS API
        const micPerm = await this.ensureMacMicrophonePermission();
        console.log(`Starting macOS recording (micPermission=${micPerm})...`);

        // 1. Primary path: native Swift AudioMixer (Core Audio Taps for system audio + AVAudioEngine for default mic)
        console.log(
          "Attempting native Swift AudioMixer (Core Audio Taps + AVAudioEngine)...",
        );
        const swiftResult = await this.trySwiftAudioRecording();
        if (swiftResult.success) return swiftResult;
        console.warn(
          "Swift AudioMixer failed, falling back to FFmpeg:",
          swiftResult.error,
        );

        // 2. Fallback: detect loopback device (BlackHole / Soundflower) or real mic via FFmpeg
        const detected = await this.detectAudioDevices();

        if (detected.loopbackIndex !== null) {
          console.log("Attempting system audio + mic via loopback device...");
          const mixedResult = await this.tryFFmpegWithArgs(
            this.getSystemAudioMixedArgs(
              detected.loopbackIndex,
              detected.micIndex,
            ),
            "mixed",
          );
          if (mixedResult.success) return mixedResult;

          console.log("Mixed failed, trying system-only via loopback...");
          const sysResult = await this.tryFFmpegWithArgs(
            this.getSystemAudioLoopbackArgs(detected.loopbackIndex),
            "system-only",
          );
          if (sysResult.success) return sysResult;
        }

        // 3. Last resort: mic-only via FFmpeg using preferred mic index
        console.log(
          `Falling back to mic-only via FFmpeg (device :${detected.micIndex})...`,
        );
        return await this.tryFFmpegWithArgs(
          this.getMicrophoneOnlyArgs(detected.micIndex),
          "microphone-only",
        );
      } else {
        // Windows / Linux: try mixed first, then system-only
        console.log("Attempting FFmpeg mixed recording (system + mic)...");
        const mixedResult = await this.tryFFmpegWithArgs(
          this.getMixedRecordingArgs(),
          "mixed",
        );
        if (mixedResult.success) return mixedResult;

        console.log("Mixed failed, falling back to system audio only...");
        return await this.fallbackToSystemAudioOnly();
      }
    } catch (error: any) {
      console.error("Error starting audio recording:", error);
      this.isRecording = false;
      this.currentRecording = null;
      return { success: false, error: error.message || String(error) };
    }
  }

  // Generic FFmpeg runner — writes directly to a seekable WAV file for valid headers
  private async tryFFmpegWithArgs(
    ffmpegArgs: string[],
    mode: AudioRecording["recordingMode"],
  ): Promise<{ success: boolean; error?: string }> {
    return new Promise((resolve) => {
      let settled = false;
      let probeTimer: NodeJS.Timeout | null = null;
      const finish = (res: { success: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        if (probeTimer) {
          clearTimeout(probeTimer);
          probeTimer = null;
        }
        resolve(res);
      };

      try {
        const timestamp = this.currentRecording?.startTime ?? Date.now();
        const outputFile = path.join(
          this.tempDir,
          `recording-${timestamp}-${mode || "audio"}.wav`,
        );

        // Replace non-seekable pipe:1 with a seekable temp WAV file so RIFF/data sizes are valid
        const args = ffmpegArgs.map((arg) =>
          arg === "pipe:1" ? outputFile : arg,
        );
        const finalArgs = ["-y", ...args];

        const ffmpegPath = this.resolveFFmpegPath();
        const proc = spawn(ffmpegPath, finalArgs, {
          stdio: ["pipe", "pipe", "pipe"],
        });
        this.ffmpegProcess = proc;
        this.activeBackend = "ffmpeg";

        if (this.currentRecording) {
          this.currentRecording.filePath = outputFile;
          this.currentRecording.recordingMode = mode;
        }

        let hasError = false;
        let lastErrorMsg = "";

        proc.stderr?.on("data", (data: Buffer) => {
          const msg = data.toString();
          console.log(`FFmpeg [${mode}] stderr: ${msg.trim()}`);
          if (
            msg.includes("Input/output error") ||
            msg.includes("Device or resource busy") ||
            msg.includes("Permission denied") ||
            msg.includes("No such device") ||
            msg.includes("Invalid device") ||
            msg.includes("Error opening input")
          ) {
            hasError = true;
            lastErrorMsg = msg.trim();
          }
        });

        proc.on("error", (err) => {
          console.error(`FFmpeg [${mode}] process error:`, err);
          hasError = true;
          this.ffmpegProcess = null;
          this.activeBackend = null;
          this.isRecording = false;
          finish({ success: false, error: err.message });
        });

        proc.on("exit", (code) => {
          console.log(`FFmpeg [${mode}] exited with code: ${code}`);
          if (!settled) {
            this.ffmpegProcess = null;
            this.activeBackend = null;
            this.isRecording = false;
            finish({
              success: false,
              error: lastErrorMsg || `FFmpeg [${mode}] exited early (${code})`,
            });
            return;
          }
          if (this.currentRecording && fs.existsSync(outputFile)) {
            this.currentRecording.endTime = Date.now();
            this.currentRecording.duration =
              this.currentRecording.endTime - this.currentRecording.startTime;
            try {
              const data = fs.readFileSync(outputFile);
              if (data.length > 0) {
                this.currentRecording.audioBuffer = data;
              }
            } catch (e) {
              console.error("Failed reading FFmpeg output WAV:", e);
            }
          }
        });

        probeTimer = setTimeout(() => {
          if (hasError || proc.exitCode !== null) {
            if (!proc.killed) proc.kill();
            this.ffmpegProcess = null;
            this.activeBackend = null;
            finish({
              success: false,
              error: lastErrorMsg || `FFmpeg [${mode}] failed`,
            });
          } else {
            this.isRecording = true;
            if (this.currentRecording) {
              this.currentRecording.recordingMode = mode;
            }
            console.log(`FFmpeg [${mode}] recording started (${outputFile})`);
            finish({ success: true });
          }
        }, 1200);
      } catch (error: any) {
        this.ffmpegProcess = null;
        this.activeBackend = null;
        finish({ success: false, error: error.message });
      }
    });
  }

  public async stopRecording(): Promise<{
    success: boolean;
    recording?: AudioRecording;
    error?: string;
  }> {
    if (!this.isRecording || !this.currentRecording) {
      return { success: false, error: "No recording in progress" };
    }

    const recording = this.currentRecording;
    const proc = this.ffmpegProcess;
    const backend = this.activeBackend;

    try {
      if (proc && proc.exitCode === null) {
        await new Promise<void>((resolve) => {
          let finished = false;
          const done = () => {
            if (finished) return;
            finished = true;
            clearTimeout(termTimer);
            clearTimeout(killTimer);
            resolve();
          };

          proc.once("exit", done);

          // Ask process to flush and finalize the WAV header gracefully first
          try {
            if (backend === "swift") {
              proc.stdin?.write("q\n");
            } else {
              proc.stdin?.write("q");
            }
            proc.stdin?.end();
          } catch {
            // Fall through to SIGTERM backup below
          }

          // Only send SIGTERM if graceful quit doesn't finish promptly
          const termTimer = setTimeout(() => {
            if (!proc.killed && proc.exitCode === null) {
              console.log(`Sending SIGTERM to ${backend || "audio"} process`);
              proc.kill("SIGTERM");
            }
          }, 1500);

          const killTimer = setTimeout(() => {
            if (!proc.killed && proc.exitCode === null) {
              console.log(`Force killing ${backend || "audio"} process`);
              proc.kill("SIGKILL");
            }
            done();
          }, 3500);
        });
      }

      // Ensure file buffer is loaded after graceful close/header finalization
      if (recording.filePath && fs.existsSync(recording.filePath)) {
        try {
          const data = fs.readFileSync(recording.filePath);
          if (data.length > 0) {
            recording.audioBuffer = data;
          }
        } catch (e) {
          console.error("Failed reading finalized WAV file:", e);
        }
      }

      recording.endTime = Date.now();
      recording.duration = recording.endTime - recording.startTime;

      this.completedRecordings.push({ ...recording });
      this.isRecording = false;
      this.ffmpegProcess = null;
      this.activeBackend = null;
      this.pendingAudioForProcessing = true;

      // Save debug copy to audio/ folder so you can listen to what was captured
      if (recording.audioBuffer && recording.audioBuffer.length > 0) {
        try {
          const debugDir = this.getDebugAudioDir();
          const debugFile = path.join(
            debugDir,
            `recording-${recording.startTime}-${recording.recordingMode || "unknown"}.wav`,
          );
          fs.writeFileSync(debugFile, recording.audioBuffer);
          console.log(
            `Debug audio saved (${recording.recordingMode}, ${Math.round((recording.duration || 0) / 1000)}s, ${recording.audioBuffer.length} bytes): ${debugFile}`,
          );
        } catch (e) {
          console.error("Failed to save debug audio:", e);
        }
      } else {
        console.warn(
          `Recording stopped but audioBuffer is empty! Mode: ${recording.recordingMode}`,
        );
      }

      console.log("Audio recording stopped:", {
        backend,
        mode: recording.recordingMode,
        duration: recording.duration,
        bufferSize: recording.audioBuffer?.length ?? 0,
      });

      return { success: true, recording };
    } catch (error: any) {
      console.error("Error stopping audio recording:", error);
      this.isRecording = false;
      this.currentRecording = null;
      this.ffmpegProcess = null;
      this.activeBackend = null;
      return { success: false, error: error.message };
    } finally {
      this.currentRecording = null;
    }
  }

  public getRecordingStatus(): {
    isRecording: boolean;
    recording?: AudioRecording;
  } {
    return {
      isRecording: this.isRecording,
      recording: this.currentRecording || undefined,
    };
  }

  public hasPendingAudio(): boolean {
    return (
      this.pendingAudioForProcessing && this.completedRecordings.length > 0
    );
  }

  public clearPendingAudio(): void {
    this.pendingAudioForProcessing = false;
  }

  public async getAudioBase64(filePath: string): Promise<string> {
    try {
      const audioData = fs.readFileSync(filePath);
      return audioData.toString("base64");
    } catch (error) {
      console.error("Error reading audio file:", error);
      throw error;
    }
  }

  public async saveCurrentRecordingForProcessing(): Promise<string | null> {
    // Use the latest completed recording (stopRecording was already called before processing)
    const latestRecording =
      this.completedRecordings[this.completedRecordings.length - 1];

    if (latestRecording) {
      // Swift case: audio is on disk as a file
      if (latestRecording.filePath && fs.existsSync(latestRecording.filePath)) {
        const audioData = await fs.promises.readFile(latestRecording.filePath);
        if (audioData.length > 0) {
          // Also load buffer if not already set
          if (!latestRecording.audioBuffer) {
            latestRecording.audioBuffer = audioData;
          }
          console.log(
            `Using Swift audio file for AI: ${latestRecording.filePath} (${audioData.length} bytes)`,
          );
          return latestRecording.filePath;
        }
      }

      // FFmpeg case: audio is in buffer
      if (
        latestRecording.audioBuffer &&
        latestRecording.audioBuffer.length > 0
      ) {
        const fileName = `recording-${latestRecording.startTime}-${latestRecording.recordingMode}.wav`;
        const filePath = path.join(this.tempDir, fileName);
        await fs.promises.writeFile(filePath, latestRecording.audioBuffer);
        latestRecording.filePath = filePath;

        // Also copy to debug audio/ folder (sent-to-ai marker)
        try {
          const debugDir = this.getDebugAudioDir();
          const debugSentFile = path.join(
            debugDir,
            `sent-to-ai-${Date.now()}-${latestRecording.recordingMode}.wav`,
          );
          await fs.promises.writeFile(
            debugSentFile,
            latestRecording.audioBuffer,
          );
          console.log(`Debug sent-to-ai copy: ${debugSentFile}`);
        } catch (e) {
          // Non-fatal
        }

        console.log(
          `Audio saved for AI processing: ${filePath} (${latestRecording.audioBuffer.length} bytes, mode: ${latestRecording.recordingMode})`,
        );
        return filePath;
      }

      console.warn(
        `Latest recording has no audio data! mode=${latestRecording.recordingMode}, bufferSize=${latestRecording.audioBuffer?.length ?? 0}`,
      );
      return null;
    }

    // No completed recording — check if still recording (shouldn't happen after our fix, but as safety)
    if (this.isRecording && this.currentRecording) {
      if (
        this.currentRecording.audioBuffer &&
        this.currentRecording.audioBuffer.length > 0
      ) {
        const fileName = `recording-${this.currentRecording.startTime}-partial.wav`;
        const filePath = path.join(this.tempDir, fileName);
        await fs.promises.writeFile(
          filePath,
          this.currentRecording.audioBuffer,
        );
        return filePath;
      }
    }

    console.log("No audio recording available for processing");
    return null;
  }

  public getLatestRecording(): AudioRecording | null {
    if (this.isRecording && this.currentRecording) {
      return this.currentRecording;
    }

    return this.completedRecordings.length > 0
      ? this.completedRecordings[this.completedRecordings.length - 1]
      : null;
  }

  public cleanupRecording(filePath: string): void {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        console.log("Cleaned up audio file:", filePath);
      }
    } catch (error) {
      console.error("Error cleaning up audio file:", error);
    }
  }

  public cleanupAllRecordings(): void {
    try {
      if (this.isRecording && this.ffmpegProcess) {
        this.ffmpegProcess.kill("SIGTERM");
        this.isRecording = false;
        this.currentRecording = null;
        this.ffmpegProcess = null;
      }

      this.completedRecordings = [];

      if (fs.existsSync(this.tempDir)) {
        const files = fs.readdirSync(this.tempDir);
        files.forEach((file) => {
          // Keep permanent audio files that were sent to AI
          if (file.startsWith("sent-to-ai-")) {
            console.log("Preserving permanent audio file:", file);
            return;
          }

          // Delete temporary files (partial recordings, etc.)
          const filePath = path.join(this.tempDir, file);
          try {
            fs.unlinkSync(filePath);
            console.log("Cleaned up temporary audio file:", file);
          } catch (error) {
            console.error(`Error deleting audio file ${filePath}:`, error);
          }
        });

        console.log(
          "Cleaned up temporary audio recordings (preserved sent-to-ai files)",
        );
      }
    } catch (error) {
      console.error("Error cleaning up all recordings:", error);
    }
  }

  private async fallbackToSystemAudioOnly(): Promise<{
    success: boolean;
    error?: string;
  }> {
    console.log("Falling back to system audio only recording...");

    try {
      if (this.ffmpegProcess) {
        this.ffmpegProcess.kill();
        this.ffmpegProcess = null;
      }

      const fallbackArgs = this.getSystemAudioOnlyArgs();

      this.ffmpegProcess = spawn(this.resolveFFmpegPath(), fallbackArgs);

      // Collect audio data in memory
      const audioChunks: Buffer[] = [];

      this.ffmpegProcess.stdout?.on("data", (chunk: Buffer) => {
        audioChunks.push(chunk);

        // Update current recording buffer in real-time for AI processing
        if (this.currentRecording) {
          this.currentRecording.audioBuffer = Buffer.concat(audioChunks);
        }
      });

      this.ffmpegProcess.stderr?.on("data", (data: Buffer) => {
        console.error("FFmpeg fallback stderr:", data.toString());
      });

      this.ffmpegProcess.on("error", (error) => {
        console.error("FFmpeg fallback process error:", error);
        this.isRecording = false;
        this.currentRecording = null;
      });

      this.ffmpegProcess.on("exit", (code) => {
        console.log(`FFmpeg fallback process exited with code: ${code}`);
        if (this.currentRecording) {
          this.currentRecording.endTime = Date.now();
          this.currentRecording.duration =
            this.currentRecording.endTime - this.currentRecording.startTime;
          // Store audio data in memory
          this.currentRecording.audioBuffer = Buffer.concat(audioChunks);
          this.currentRecording.recordingMode = "system-only";
        }
      });

      this.isRecording = true;
      if (this.currentRecording) {
        this.currentRecording.recordingMode = "system-only";
      }
      console.log(
        "Audio recording started (system audio only fallback, in memory)",
      );

      return { success: true };
    } catch (error: any) {
      console.error("Error in fallback recording:", error);
      this.isRecording = false;
      this.currentRecording = null;
      return { success: false, error: error.message || String(error) };
    }
  }

  private async trySwiftAudioRecording(): Promise<{
    success: boolean;
    error?: string;
  }> {
    const swiftHelperPath = this.getSwiftHelperPath();

    if (!fs.existsSync(swiftHelperPath)) {
      console.error("Swift AudioMixer not found at:", swiftHelperPath);
      return {
        success: false,
        error: `Swift AudioMixer not found at ${swiftHelperPath}`,
      };
    }

    try {
      fs.chmodSync(swiftHelperPath, "755");
    } catch (e) {
      console.warn("Could not chmod Swift AudioMixer:", e);
    }

    const timestamp = this.currentRecording?.startTime ?? Date.now();
    const fileName = `recording-${timestamp}.wav`;
    const filePath = path.join(this.tempDir, fileName);

    return new Promise((resolve) => {
      let settled = false;
      let stdoutBuffer = "";
      let stderrBuffer = "";

      const finish = (res: { success: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        resolve(res);
      };

      const readyTimer = setTimeout(() => {
        console.error("Swift AudioMixer READY timeout");
        try {
          proc.kill("SIGTERM");
        } catch {}
        this.ffmpegProcess = null;
        this.activeBackend = null;
        this.isRecording = false;
        finish({
          success: false,
          error:
            stderrBuffer.trim() ||
            "Swift AudioMixer timed out waiting for READY",
        });
      }, 8000);

      let proc: ChildProcess;
      try {
        proc = spawn(swiftHelperPath, [filePath, "--mode", "mixed"], {
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err: any) {
        finish({
          success: false,
          error: err.message || "Failed to spawn Swift AudioMixer",
        });
        return;
      }

      this.currentRecording = {
        startTime: timestamp,
        recordingMode: "mixed",
        filePath,
      };
      this.ffmpegProcess = proc;
      this.activeBackend = "swift";

      proc.stdout?.on("data", (data: Buffer) => {
        stdoutBuffer += data.toString();
        const lines = stdoutBuffer.split("\n");
        stdoutBuffer = lines.pop() ?? "";

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          console.log("Swift AudioMixer:", line);

          if (line.startsWith("READY ")) {
            try {
              const info = JSON.parse(line.slice("READY ".length));
              if (this.currentRecording) {
                if (
                  info.mode === "mixed" ||
                  info.mode === "system-only" ||
                  info.mode === "microphone-only"
                ) {
                  this.currentRecording.recordingMode = info.mode;
                }
              }
            } catch {
              // Keep default mode if JSON parsing fails
            }
            this.isRecording = true;
            finish({ success: true });
          } else if (line.startsWith("STOPPED ")) {
            console.log("Swift AudioMixer finalized:", line);
          }
        }
      });

      proc.stderr?.on("data", (data: Buffer) => {
        const msg = data.toString();
        stderrBuffer += msg;
        console.log("Swift AudioMixer stderr:", msg.trim());
      });

      proc.on("error", (error) => {
        console.error("Swift AudioMixer process error:", error);
        this.isRecording = false;
        this.ffmpegProcess = null;
        this.activeBackend = null;
        if (!settled) {
          finish({ success: false, error: error.message });
        }
      });

      proc.on("exit", (code) => {
        console.log(`Swift AudioMixer exited with code: ${code}`);
        if (!settled) {
          this.isRecording = false;
          this.ffmpegProcess = null;
          this.activeBackend = null;
          finish({
            success: false,
            error:
              stderrBuffer.trim() ||
              `Swift AudioMixer exited with code ${code}`,
          });
          return;
        }

        if (this.currentRecording && fs.existsSync(filePath)) {
          this.currentRecording.endTime = Date.now();
          this.currentRecording.duration =
            this.currentRecording.endTime - this.currentRecording.startTime;
          try {
            const data = fs.readFileSync(filePath);
            if (data.length > 0) {
              this.currentRecording.audioBuffer = data;
            }
          } catch (error) {
            console.error("Error reading Swift audio file:", error);
          }
        }
      });
    });
  }
}
