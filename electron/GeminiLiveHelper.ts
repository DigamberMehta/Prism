import { StreamingSession, nativeModels, TRANSCRIBE, listeningModel } from "./StreamingSession";
import { ChildProcess, spawn } from "child_process";
import { app, systemPreferences } from "electron";
import fs from "node:fs";
import path from "node:path";
import {
  StandardAudioSession,
  DIRECT_AUDIO_MODE_ID,
  DIRECT_AUDIO_API_MODEL,
  DEFAULT_SILENCE_THRESHOLD,
} from "./StandardAudioSession";
import { TextLiveSession, DEFAULT_LIVE_MODEL, textModel, formatDurationMs } from "./TextLiveSession";
import { CompressedScreenshot, ScreenshotHelper } from "./ScreenshotHelper";

export { DEFAULT_LIVE_MODEL, DIRECT_AUDIO_MODE_ID };

import { buildInterviewSystemPrompt, type PinnedDocument } from "./InterviewPrompt";
export { buildInterviewSystemPrompt, type PinnedDocument } from "./InterviewPrompt";

export interface LiveStatus {
  isLiveAudioActive: boolean;
  isScreenWatchActive: boolean;
  isConnected: boolean;
  model: string;
  audioMode: "system" | "mixed";
  responseMode: "TEXT" | "AUDIO_TRANSCRIBED";
  lastSnapshotKB?: number;
  lastError?: string | null;
  framesSent: number;
  framesSkipped: number;
  micActive?: boolean;
  sysActive?: boolean;
  micPeak?: number;
  sysPeak?: number;
  micNonZero?: number;
  sysNonZero?: number;
  sysSamples?: number;
  micSamples?: number;
}

export type VadMode = "normal" | "calm" | "patient";

export interface UsageEvent {
  source: "live" | "api" | "direct-audio";
  model: string;
  responseMode?: "TEXT" | "AUDIO_TRANSCRIBED";
  usage: any;
}

export interface GeminiLiveDeps {
  getApiKey: () => Promise<string | undefined>;
  getAnswerModel?: () => Promise<string>;
  getLiveModel: () => Promise<string>;
  getThinkingLevel: () => Promise<string>;
  getLiveAudioMode: () => Promise<"system" | "mixed">;
  getInterviewRole?: () => Promise<string>;
  getCodingLanguage?: () => Promise<string>;
  getVadMode?: () => Promise<VadMode>;
  getSilenceThreshold?: () => Promise<number>;
  getMaxOutputTokens?: () => Promise<number>;
  getPinnedDocuments?: () => Promise<PinnedDocument[]>;
  getScreenshotHelper: () => ScreenshotHelper | null;
  onStatusChange: (status: LiveStatus) => void;
  onTextChunk: (text: string) => void;
  onTurnComplete: (fullText: string) => void;
  onTurnStart: () => void;
  onError: (message: string) => void;
  onInputTranscript?: (text: string) => void;
  onUsage?: (event: UsageEvent) => void;
  log?: (message: string) => void;
}

export class GeminiLiveHelper {
  private deps: GeminiLiveDeps;
  private session?: TextLiveSession | StreamingSession | StandardAudioSession;
  private starting = false;
  private switchSeq = 0;
  private audioProcess: ChildProcess | null = null;
  private screenWatchTimer: NodeJS.Timeout | null = null;
  private isCapturingFrame = false;

  private isLiveAudioActive = false;
  private isScreenWatchActive = false;
  private isConnected = false;
  private isSetupComplete = false;
  private activeModel = DEFAULT_LIVE_MODEL;
  private activeAudioMode: "system" | "mixed" = "system";
  private activeRole = "Full Stack";
  private activeCodingLanguage = "Java";
  private pinnedDocuments = new Map<string, PinnedDocument>();
  private lastSnapshotKB: number | undefined;
  private lastWatchFrame: string | undefined;
  private lastError: string | null = null;
  private framesSent = 0;
  private framesSkipped = 0;
  private micActive = false;
  private sysActive = false;
  private micPeak = 0;
  private sysPeak = 0;
  private micNonZero = 0;
  private sysNonZero = 0;
  private micSamples = 0;
  private sysSamples = 0;

  constructor(deps: GeminiLiveDeps) {
    this.deps = deps;
  }

  private log(msg: string): void {
    const line = `[GeminiLive] ${msg}`;
    if (this.deps.log) {
      this.deps.log(line);
    } else {
      console.log(line);
    }
  }

  public getStatus(): LiveStatus {
    return {
      isLiveAudioActive: this.isLiveAudioActive,
      isScreenWatchActive: this.isScreenWatchActive,
      isConnected: this.isConnected && this.isSetupComplete,
      model: this.activeModel,
      audioMode: this.activeAudioMode,
      responseMode: nativeModels.has(this.activeModel) ? "AUDIO_TRANSCRIBED" : "TEXT",
      lastSnapshotKB: this.lastSnapshotKB,
      lastError: this.lastError,
      framesSent: this.framesSent,
      framesSkipped: this.framesSkipped,
      micActive: this.micActive,
      sysActive: this.sysActive,
      micPeak: this.micPeak,
      sysPeak: this.sysPeak,
      micNonZero: this.micNonZero,
      sysNonZero: this.sysNonZero,
      micSamples: this.micSamples,
      sysSamples: this.sysSamples,
    };
  }

  private emitStatus(): void {
    this.deps.onStatusChange(this.getStatus());
  }

  private getSwiftHelperPath(): string {
    if (app.isPackaged) {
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
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return candidates[0];
  }

  public async toggleLiveAudio(): Promise<{
    success: boolean;
    active: boolean;
    error?: string;
  }> {
    if (this.isLiveAudioActive) {
      await this.stopLiveSession();
      return { success: true, active: false };
    }
    const res = await this.startLiveSession();
    return { ...res, active: this.isLiveAudioActive };
  }

  public async startLiveSession() {
    if (this.starting) return { success: false, error: "Live is starting" };
    this.starting = true;
    try {
      return await this.startListening();
    } catch (err: any) {
      await this.stopLiveSession();
      this.lastError = err?.message || "Could not start listening.";
      this.deps.onError(this.lastError!);
      return { success: false, error: this.lastError! };
    } finally {
      this.starting = false;
    }
  }

  private async startListening(): Promise<{
    success: boolean;
    error?: string;
  }> {
    if (this.isLiveAudioActive) {
      return { success: true };
    }

    const apiKey = await this.deps.getApiKey();
    if (!apiKey) {
      const err = "API key not found. Please set your Gemini API key in settings.";
      this.lastError = err;
      this.emitStatus();
      this.deps.onError(err);
      return { success: false, error: err };
    }

    const [model, audioMode, role, lang, vad, max, thinking, docs, silenceThreshold] = await Promise.all([
      this.deps.getLiveModel(), this.deps.getLiveAudioMode(), this.deps.getInterviewRole?.(),
      this.deps.getCodingLanguage?.(), this.deps.getVadMode?.(), this.deps.getMaxOutputTokens?.(),
      this.deps.getThinkingLevel(), this.deps.getPinnedDocuments?.(), this.deps.getSilenceThreshold?.(),
    ]);
    this.activeAudioMode = audioMode || "system";
    this.framesSent = this.framesSkipped = 0;
    const startAt = Date.now();
    const session = await this.buildSession({
      apiKey,
      model,
      role,
      lang,
      vad,
      max,
      thinking,
      docs,
      silenceThreshold,
    });
    if (!session) return { success: false, error: "Live stopped" };
    const sessionReadyMs = Date.now() - startAt;

    // Ensure macOS mic permission if mixed mode is requested
    if (process.platform === "darwin" && this.activeAudioMode === "mixed") {
      try {
        const status = systemPreferences.getMediaAccessStatus("microphone");
        if (status === "not-determined") {
          await systemPreferences.askForMediaAccess("microphone");
        }
      } catch (e) {
        this.log(`Mic permission check warning: ${e}`);
      }
    }

    this.isLiveAudioActive = true;
    const audioStartAt = Date.now();
    const audioOk = await this.startAudioStream();
    const audioReadyMs = Date.now() - audioStartAt;
    if (this.session !== session) return { success: false, error: "Live stopped" };
    this.isConnected = this.isSetupComplete = audioOk.success;
    if (!audioOk.success) {
      await this.stopLiveSession();
      this.lastError = audioOk.error || "Failed to start audio stream";
      this.emitStatus();
      this.deps.onError(this.lastError);
      return audioOk;
    }

    this.log(
      `[Timing] Started ${this.activeModel} | session=${formatDurationMs(sessionReadyMs)} | audio=${formatDurationMs(audioReadyMs)} | total=${formatDurationMs(Date.now() - startAt)}`,
    );
    this.emitStatus();
    return { success: true };
  }

  private async buildSession(params: {
    apiKey: string;
    model: string;
    role?: string;
    lang?: string;
    vad?: VadMode;
    max?: number;
    thinking: string;
    docs?: PinnedDocument[];
    silenceThreshold?: number;
    guard?: () => boolean;
  }): Promise<TextLiveSession | StreamingSession | StandardAudioSession | null> {
    const isDirectAudio = params.model === DIRECT_AUDIO_MODE_ID;
    this.activeModel = isDirectAudio ? DIRECT_AUDIO_MODE_ID : listeningModel(params.model);
    this.activeRole = params.role || "Full Stack";
    this.activeCodingLanguage = params.lang || "Java";
    this.pinnedDocuments.clear();
    for (const doc of params.docs || []) this.setPinnedDocument(doc);
    this.lastError = null;
    const prompt = () => buildInterviewSystemPrompt({
      role: this.activeRole,
      codingLanguage: this.activeCodingLanguage,
      nativeAudio: nativeModels.has(this.activeModel),
      pinnedDocs: Array.from(this.pinnedDocuments.values()),
    });
    const pauseFrames = params.vad === "normal" ? 13 : params.vad === "patient" ? 24 : 18;
    const maxTokens = Math.min(8000, Math.max(500, params.max || 1500));

    if (isDirectAudio) {
      const direct = new StandardAudioSession(this.deps, params.apiKey, prompt, {
        modelId: DIRECT_AUDIO_API_MODEL,
        pauseFrames,
        maxTokens,
        thinking: params.thinking,
        silenceThreshold: params.silenceThreshold ?? DEFAULT_SILENCE_THRESHOLD,
      });
      this.session = direct;
      this.log(`Listening with ${DIRECT_AUDIO_MODE_ID}, replies via standard API ${DIRECT_AUDIO_API_MODEL} (direct audio → text only)`);
      return direct;
    }

    const answerModel =
      this.activeModel === TRANSCRIBE
        ? textModel(await this.deps.getAnswerModel?.())
        : textModel(this.activeModel);
    if (params.guard && !params.guard()) return null;

    const answers = new TextLiveSession(
      this.deps,
      params.apiKey,
      answerModel,
      prompt,
      pauseFrames,
      maxTokens,
      params.thinking,
    );
    if (nativeModels.has(this.activeModel) || this.activeModel === TRANSCRIBE) {
      const stream = new StreamingSession({
        deps: this.deps,
        key: params.apiKey,
        model: this.activeModel,
        answers,
        prompt,
        pauseFrames,
        maxTokens,
        thinking: params.thinking,
        status: (ready, error) => {
          if (this.session !== stream) return;
          this.isConnected = ready;
          this.lastError = error || null;
          this.emitStatus();
        },
        failed: (message) => {
          if (this.session !== stream) return;
          this.lastError = message;
          void this.stopLiveSession();
          this.deps.onError(message);
        },
      });
      this.session = stream;
      await stream.start();
      if (this.session !== stream || (params.guard && !params.guard())) {
        if (this.session === stream) this.session = undefined;
        stream.stop();
        return null;
      }
      this.log(`Listening with ${this.activeModel}, replies via ${nativeModels.has(this.activeModel) ? "billable native audio + transcript" : answerModel + " (text only)"}`);
      return stream;
    }

    this.session = answers;
    this.log(`Listening with ${this.activeModel}, replies via ${answerModel} (text only)`);
    return answers;
  }

  /**
   * Seamlessly switch the active Live session to the newly selected model without
   * tearing down AudioMixer or forcing the user to manually reconnect.
   * Always stops the old session before starting the new one so no billed native
   * audio session is ever left running behind a different selection.
   */
  public async switchModel(): Promise<{
    success: boolean;
    switched: boolean;
    error?: string;
  }> {
    if (!this.isLiveAudioActive) {
      return { success: true, switched: false };
    }

    const seq = ++this.switchSeq;
    const isCurrent = () => this.switchSeq === seq && this.isLiveAudioActive;

    const apiKey = await this.deps.getApiKey();
    if (!isCurrent()) return { success: false, switched: false, error: "Live stopped" };
    if (!apiKey) {
      await this.stopLiveSession();
      const err = "API key not found. Please set your Gemini API key in settings.";
      this.lastError = err;
      this.emitStatus();
      this.deps.onError(err);
      return { success: false, switched: false, error: err };
    }

    const [model, audioMode, role, lang, vad, max, thinking, docs, silenceThreshold] = await Promise.all([
      this.deps.getLiveModel(), this.deps.getLiveAudioMode(), this.deps.getInterviewRole?.(),
      this.deps.getCodingLanguage?.(), this.deps.getVadMode?.(), this.deps.getMaxOutputTokens?.(),
      this.deps.getThinkingLevel(), this.deps.getPinnedDocuments?.(), this.deps.getSilenceThreshold?.(),
    ]);
    if (!isCurrent()) return { success: false, switched: false, error: "Live stopped" };

    const targetModel = model === DIRECT_AUDIO_MODE_ID ? DIRECT_AUDIO_MODE_ID : listeningModel(model);
    if (targetModel === this.activeModel && this.session) {
      return { success: true, switched: false };
    }

    const previousModel = this.activeModel;
    const previousScreen = this.lastWatchFrame ?? this.session?.screen;
    const switchStartAt = Date.now();
    this.log(`Switching Live mode seamlessly: ${previousModel} → ${targetModel}`);

    // Strictly dispose the old session BEFORE starting the new one.
    this.session?.stop();
    this.session = undefined;
    this.isConnected = this.isSetupComplete = false;
    this.activeModel = targetModel;
    this.activeAudioMode = audioMode || this.activeAudioMode;
    this.emitStatus();

    try {
      const sessionStartAt = Date.now();
      const nextSession = await this.buildSession({
        apiKey,
        model: targetModel,
        role,
        lang,
        vad,
        max,
        thinking,
        docs,
        silenceThreshold,
        guard: isCurrent,
      });
      const sessionMs = Date.now() - sessionStartAt;
      if (!nextSession || !isCurrent()) {
        if (nextSession) {
          nextSession.stop();
          if (this.session === nextSession) this.session = undefined;
        }
        return { success: false, switched: false, error: "Switch superseded" };
      }

      if (this.isScreenWatchActive && previousScreen) {
        nextSession.screen = previousScreen;
      }

      let audioMs = 0;
      if (!this.audioProcess) {
        const audioStartAt = Date.now();
        const audioOk = await this.startAudioStream();
        audioMs = Date.now() - audioStartAt;
        if (!isCurrent() || this.session !== nextSession) {
          return { success: false, switched: false, error: "Live stopped" };
        }
        if (!audioOk.success) {
          await this.stopLiveSession();
          this.lastError = audioOk.error || "Failed to start audio stream";
          this.emitStatus();
          this.deps.onError(this.lastError);
          return { success: false, switched: false, error: this.lastError };
        }
      }

      this.isConnected = this.isSetupComplete = true;
      this.log(
        `[Timing] Switched ${previousModel} → ${targetModel} | session=${formatDurationMs(sessionMs)}${audioMs ? ` | audio=${formatDurationMs(audioMs)}` : " | audio=kept"} | total=${formatDurationMs(Date.now() - switchStartAt)}`,
      );
      this.emitStatus();
      return { success: true, switched: true };
    } catch (err: any) {
      if (!isCurrent()) return { success: false, switched: false, error: "Switch superseded" };
      await this.stopLiveSession();
      this.lastError = err?.message || "Could not switch Live mode.";
      this.emitStatus();
      this.deps.onError(this.lastError!);
      return { success: false, switched: false, error: this.lastError! };
    }
  }

  public async stopLiveSession(): Promise<void> {
    this.switchSeq++;
    this.log("Stopping Gemini Live session...");
    this.isLiveAudioActive = false;
    this.stopScreenWatch();
    this.session?.stop();
    this.session = undefined;
    this.isConnected = this.isSetupComplete = false;
    this.micActive = this.sysActive = false;
    this.micPeak = this.sysPeak = 0;
    this.emitStatus();
    await this.stopAudioStream();
  }

  public resetConversation() {
    this.session?.reset();
  }

  private async startAudioStream(): Promise<{
    success: boolean;
    error?: string;
  }> {
    if (process.platform !== "darwin") {
      return {
        success: false,
        error: "Live Swift AudioMixer streaming is currently macOS-only.",
      };
    }

    const helperPath = this.getSwiftHelperPath();
    if (!fs.existsSync(helperPath)) {
      return {
        success: false,
        error: `Swift AudioMixer not found at ${helperPath}`,
      };
    }

    try {
      fs.chmodSync(helperPath, "755");
    } catch {
      // non-fatal
    }

    return new Promise((resolve) => {
      let settled = false;
      let stderrBuf = "";
      let pendingPcm: Buffer = Buffer.alloc(0);
      const PCM_CHUNK_BYTES = 3200; // 100ms of 16kHz mono Int16 PCM

      const finish = (res: { success: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        resolve(res);
      };

      const readyTimer = setTimeout(() => {
        this.log("AudioMixer READY timeout");
        finish({
          success: false,
          error:
            stderrBuf.trim() || "AudioMixer timed out waiting for READY",
        });
      }, 8000);

      let proc: ChildProcess;
      try {
        proc = spawn(
          helperPath,
          ["--stream-pcm", "--mode", this.activeAudioMode, "--sample-rate", "16000"],
          { stdio: ["pipe", "pipe", "pipe"] },
        );
      } catch (err: any) {
        finish({ success: false, error: err.message || String(err) });
        return;
      }

      this.audioProcess = proc;
      proc.stdout?.on("data", (chunk: Buffer) => {
        if (proc !== this.audioProcess || !this.isLiveAudioActive) return;
        pendingPcm =
          pendingPcm.length > 0 ? Buffer.concat([pendingPcm, chunk]) : chunk;

        // Segment the local 16 kHz stream in 100 ms frames.
        while (pendingPcm.length >= PCM_CHUNK_BYTES) {
          const slice = Buffer.from(pendingPcm.subarray(0, PCM_CHUNK_BYTES));
          pendingPcm = pendingPcm.subarray(PCM_CHUNK_BYTES);

          // Compute RMS energy of 16-bit LE PCM slice
          let sumSq = 0;
          const samples = slice.length >> 1;
          for (let i = 0; i < samples; i++) {
            const v = slice.readInt16LE(i * 2) / 32768;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / Math.max(1, samples));
          this.session?.acceptFrame(slice, rms);
        }
      });

      proc.stderr?.on("data", (data: Buffer) => {
        const msg = data.toString("utf8");
        if (this.audioProcess !== proc) return;
        stderrBuf = (stderrBuf + msg).slice(-4096);
        for (const rawLine of msg.split("\n")) {
          const line = rawLine.trim();
          if (!line) continue;
          if (line.startsWith("LEVEL ")) {
            try {
              const info = JSON.parse(line.slice("LEVEL ".length));
              this.micActive = Boolean(info.micActive);
              this.sysActive = Boolean(info.sysActive);
              this.micPeak = Number(info.micPeak) || 0;
              this.sysPeak = Number(info.sysPeak) || 0;
              this.micNonZero = Number(info.micNonZero) || 0;
              this.sysNonZero = Number(info.sysNonZero) || 0;
              this.micSamples = Number(info.micSamples) || 0;
              this.sysSamples = Number(info.sysSamples) || 0;
              this.emitStatus();
            } catch {
              // ignore malformed level line
            }
            continue;
          }
          this.log(`[AudioMixer] ${line}`);
          if (line.startsWith("READY ")) {
            try {
              const info = JSON.parse(line.slice("READY ".length));
              this.micActive = Boolean(info.micActive);
              this.sysActive = Boolean(info.systemActive);
              this.emitStatus();
            } catch {
              // ignore
            }
            finish({ success: true });
          }
        }
      });

      proc.on("error", (err) => {
        this.log(`AudioMixer spawn error: ${err.message}`);
        if (this.audioProcess === proc) {
          this.audioProcess = null;
          if (settled && this.isLiveAudioActive) void this.stopLiveSession();
        }
        finish({ success: false, error: err.message });
      });

      proc.on("exit", (code) => {
        this.log(`AudioMixer exited with code ${code}`);
        if (this.audioProcess !== proc) { finish({ success: false, error: "Live stopped" }); return; }
        this.audioProcess = null;
        if (!settled) {
          finish({
            success: false,
            error: stderrBuf.trim() || `AudioMixer exited (${code})`,
          });
        } else if (this.isLiveAudioActive) {
          this.lastError = "Audio stream stopped unexpectedly";
          this.stopLiveSession();
        }
      });
    });
  }

  private async stopAudioStream(): Promise<void> {
    const proc = this.audioProcess;
    if (!proc) return;
    this.audioProcess = null;

    if (proc.exitCode !== null) return;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      };

      proc.once("exit", finish);

      try {
        proc.stdin?.write("q\n");
        proc.stdin?.end();
      } catch {
        // ignore
      }

      const termTimer = setTimeout(() => {
        if (!proc.killed && proc.exitCode === null) proc.kill("SIGTERM");
      }, 1500);

      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        finish();
      }, 3000);
    });
  }

  public async sendSnapshot(): Promise<{
    success: boolean;
    bytes?: number;
    error?: string;
  }> {
    if (!this.isLiveAudioActive || !this.isSetupComplete) {
      return {
        success: false,
        error: "Live session is not active. Press Cmd+Shift+A to start.",
      };
    }

    const session = this.session;
    const helper = this.deps.getScreenshotHelper();
    if (!helper) {
      return { success: false, error: "ScreenshotHelper not available" };
    }

    try {
      const shot = await helper.captureCompressedJpeg({
        maxWidth: 1440,
        quality: 82,
      });
      this.log(
        `Snapshot sent: ${shot.width}x${shot.height}, ${Math.round(shot.bytes / 1024)} KB (change=${shot.changeScore.toFixed(1)})`,
      );
      if (this.session !== session || !session?.enqueue({
        question: "Answer the question on this screen using the conversation and references.",
        image: shot.base64,
      })) return { success: false, error: "Live stopped or queue full" };

      this.framesSent++;
      this.lastSnapshotKB = Math.round(shot.bytes / 1024);
      this.emitStatus();
      return { success: true, bytes: shot.bytes };
    } catch (err: any) {
      this.log(`Snapshot error: ${err.message}`);
      return { success: false, error: err.message || String(err) };
    }
  }

  /**
   * Inject updated Role / Coding Language preferences into the active Live session
   * immediately (without disconnecting or losing CV/JD/conversation context).
   */
  public updateSessionPreferences(prefs: {
    role?: string;
    codingLanguage?: string;
  }): boolean {
    const nextRole = (prefs.role || this.activeRole || "Full Stack").trim();
    const nextLang = (
      prefs.codingLanguage ||
      this.activeCodingLanguage ||
      "Java"
    ).trim();
    const changed =
      nextRole !== this.activeRole || nextLang !== this.activeCodingLanguage;
    this.activeRole = nextRole;
    this.activeCodingLanguage = nextLang;

    if (!this.isLiveAudioActive || !this.isSetupComplete || !changed) {
      return false;
    }

    if (this.session instanceof StreamingSession) this.session.preferences();
    this.log(
      `Session preferences updated mid-session: role="${nextRole}", codingLanguage="${nextLang}"`,
    );
    return true;
  }

  public updateSilenceThreshold(value: number): void {
    if (this.session instanceof StandardAudioSession) {
      this.session.setSilenceThreshold(value);
    }
  }

  public updateVadMode(vad?: VadMode): void {
    if (this.session instanceof StandardAudioSession) {
      const pauseFrames = vad === "normal" ? 13 : vad === "patient" ? 24 : 18;
      this.session.setPauseFrames(pauseFrames);
    }
  }

  public updateGenerationConfig(cfg: {
    thinkingLevel?: string;
    maxOutputTokens?: number;
  }): void {
    if (this.session instanceof StandardAudioSession) {
      if (cfg.thinkingLevel) this.session.setThinkingLevel(cfg.thinkingLevel);
      if (cfg.maxOutputTokens !== undefined) {
        this.session.setMaxTokens(cfg.maxOutputTokens);
      }
      this.log(
        `Updated DirectAudio config mid-session: thinking=${cfg.thinkingLevel || "unchanged"}, maxTokens=${cfg.maxOutputTokens ?? "unchanged"}`,
      );
    } else if (this.session instanceof TextLiveSession) {
      if (cfg.thinkingLevel) this.session.setThinkingLevel(cfg.thinkingLevel);
      if (cfg.maxOutputTokens !== undefined) {
        this.session.setMaxTokens(cfg.maxOutputTokens);
      }
    } else if (this.session instanceof StreamingSession) {
      this.session.updateAnswerConfig(cfg);
    }
  }

  public setPinnedDocument(doc: PinnedDocument): void {
    this.pinnedDocuments.set(doc.id, {
      ...doc,
      text: doc.text.slice(0, 4500),
    });
    this.log(
      `Pinned ${doc.kind.toUpperCase()} "${doc.name}" separately (${Math.min(doc.text.length, 4500)} chars)`,
    );
  }

  public removePinnedDocument(id: string): void {
    this.pinnedDocuments.delete(id);
    this.session?.remove(id);
  }

  public async sendReferencePartsOnce(parts: any[], id: string) {
    if (!this.session || !this.isSetupComplete) return { success: false, error: "Start Live first." };
    if (this.session.attach(id, parts) === false) return { success: false, error: "Live is reconnecting." };
    return { success: true };
  }

  public async askFollowUpText(question: string): Promise<{
    success: boolean;
    error?: string;
  }> {
    const trimmed = question.trim();
    if (!trimmed) {
      return { success: false, error: "Question cannot be empty" };
    }
    if (!this.isLiveAudioActive || !this.isSetupComplete) {
      return { success: false, error: "Gemini Live session is not active" };
    }

    if (!this.session?.enqueue({ question: trimmed })) {
      return { success: false, error: "Live queue full" };
    }
    return { success: true };
  }

  /**
   * Hotkey 2 (Cmd+Shift+L):
   * Toggle continuous screen watch (compressed JPEG <=1024px, Q75 every 5s, skipped if unchanged).
   */
  public async toggleScreenWatch(): Promise<{
    success: boolean;
    active: boolean;
    error?: string;
  }> {
    if (this.isScreenWatchActive) {
      this.stopScreenWatch();
      return { success: true, active: false };
    }

    if (!this.isLiveAudioActive) {
      const started = await this.startLiveSession();
      if (!started.success) {
        return { success: false, active: false, error: started.error };
      }
    }

    const session = this.session;
    const helper = this.deps.getScreenshotHelper();
    helper?.resetChangeDetection();

    this.isScreenWatchActive = true;
    this.emitStatus();
    this.log("Continuous screen watch STARTED (every 5s, change-gated)");

    const tick = async () => {
      if (!this.isScreenWatchActive || !this.isLiveAudioActive || this.isCapturingFrame) {
        return;
      }
      if (!this.isSetupComplete) return;

      const sHelper = this.deps.getScreenshotHelper();
      if (!sHelper) return;

      this.isCapturingFrame = true;
      try {
        const shot = await sHelper.captureCompressedJpeg({
          maxWidth: 1024,
          quality: 75,
        });

        if (!session || this.session !== session || !this.isScreenWatchActive) return;
        // Skip unchanged / minor-jitter frames (delta < 5.0 out of 255) to save tokens
        if (this.framesSent > 0 && shot.changeScore < 5.0) {
          this.framesSkipped++;
          this.emitStatus();
          return;
        }

        this.log(
          `Watch frame cached: ${shot.width}x${shot.height}, ${Math.round(shot.bytes / 1024)} KB (change=${shot.changeScore.toFixed(1)})`,
        );
        this.lastWatchFrame = shot.base64;
        session.screen = shot.base64;
        this.lastSnapshotKB = Math.round(shot.bytes / 1024);
        this.framesSent++;
        this.emitStatus();
      } catch (err: any) {
        this.log(`Watch frame error: ${err.message}`);
      } finally {
        this.isCapturingFrame = false;
      }
    };

    // Send first frame immediately, then check every 5s
    tick();
    this.screenWatchTimer = setInterval(tick, 5000);
    return { success: true, active: true };
  }

  public stopScreenWatch(): void {
    this.lastWatchFrame = undefined;
    if (this.session) this.session.screen = undefined;
    if (this.screenWatchTimer) {
      clearInterval(this.screenWatchTimer);
      this.screenWatchTimer = null;
    }
    if (this.isScreenWatchActive) {
      this.isScreenWatchActive = false;
      this.log("Continuous screen watch STOPPED");
      this.emitStatus();
    }
  }
}
