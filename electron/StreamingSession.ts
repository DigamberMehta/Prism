import WebSocket from "ws";
import type { Part } from "@google/generative-ai";
import type { GeminiLiveDeps } from "./GeminiLiveHelper";
import { formatDurationMs, isFiller, TextLiveSession, textModel } from "./TextLiveSession";

export const TRANSCRIBE = "gemini-transcribe-live-1";
export const nativeModels = new Set(["gemini-4-live", "gemini-live-1", "gemini-3.8-live"]);

export function listeningModel(choice?: string, legacy?: string) {
  // Old versions may have stored audio models even when the UI was text only.
  if (!choice) return textModel(legacy);
  return choice === TRANSCRIBE || nativeModels.has(choice) ? choice : textModel(choice);
}

type Turn = { question?: string; image?: string };
type Options = {
  deps: GeminiLiveDeps;
  key: string;
  model: string;
  prompt: () => string;
  answers: TextLiveSession;
  maxTokens: number;
  pauseFrames: number;
  thinking: string;
  status: (ready: boolean, error?: string) => void;
  failed: (message: string) => void;
};

export class StreamingSession {
  private socket?: WebSocket;
  private ready = false;
  private standby = false;
  private stopped = false;
  private retry?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private transcriptTimer?: NodeJS.Timeout;
  private transcriptChunks: string[] = [];
  private retries = 0;
  private handle?: string;
  private partial = "";
  private quiet = 0;
  private speaking = false;
  private preRoll: Buffer[] = [];
  private backlog: { data: Buffer; rms: number }[] = [];
  private pending: Turn[] = [];
  private latestImage?: string;
  private readonly transcribe: boolean;
  private settle?: (error?: string) => void;
  // Timing telemetry
  private connectStartAt = 0;
  private wsOpenAt = 0;
  private isResumeConnect = false;
  private speechEndAt?: number;
  private firstInputTranscriptAt?: number;
  private lastInputTranscriptAt?: number;
  private turnOriginAt?: number;
  private firstOutputAt?: number;

  constructor(private opts: Options) {
    this.transcribe = opts.model === TRANSCRIBE;
    if (!this.transcribe && !nativeModels.has(opts.model)) throw new Error("Unknown Live model");
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.settle = error => error ? reject(new Error(error)) : resolve();
      this.connect();
    });
  }

  private setup() {
    if (this.transcribe) return {
      model: "models/" + TRANSCRIBE,
      generationConfig: { responseModalities: ["TEXT"] },
      inputAudioTranscription: { languageCodes: [] },
    };
    const { model, maxTokens, prompt, pauseFrames, thinking } = this.opts;
    return {
      model: "models/" + model,
      generationConfig: {
        responseModalities: ["AUDIO"], maxOutputTokens: maxTokens,
        ...(model === "gemini-4-live" ? {thinkingConfig: {
          thinkingLevel: /^(minimal|low|medium|high)$/i.test(thinking) ? thinking.toUpperCase() : "MEDIUM"
        }} : {}),
      },
      systemInstruction: {parts: [{text: prompt()}]},
      inputAudioTranscription: {}, outputAudioTranscription: {},
      realtimeInputConfig: {
        activityHandling: "NO_INTERRUPTION",
        automaticActivityDetection: {silenceDurationMs: pauseFrames * 100},
      },
      contextWindowCompression: {triggerTokens: 8000, slidingWindow: {targetTokens: 4000}},
      sessionResumption: this.handle ? {handle: this.handle} : {},
    };
  }

  private connect() {
    if (this.stopped || this.socket) return;
    this.isResumeConnect = Boolean(this.standby || this.handle);
    this.standby = false;
    this.connectStartAt = Date.now();
    this.wsOpenAt = 0;
    const ws = new WebSocket("wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=" + encodeURIComponent(this.opts.key));
    this.socket = ws;
    this.timer = setTimeout(() => ws.terminate(), 12000);
    ws.on("open", () => {
      if (this.socket === ws) {
        this.wsOpenAt = Date.now();
        ws.send(JSON.stringify({setup: this.setup()}));
      }
    });
    ws.on("error", () => this.opts.deps.log?.("Live connection error"));
    ws.on("message", data => {
      if (this.socket !== ws) return;
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.error) return this.fail(msg.error.message || "Live API error");
      if (msg.setupComplete) {
        clearTimeout(this.timer);
        const now = Date.now();
        const wsOpenMs = this.wsOpenAt ? this.wsOpenAt - this.connectStartAt : 0;
        const setupMs = this.wsOpenAt ? now - this.wsOpenAt : 0;
        this.opts.deps.log?.(
          `[Timing][LiveWS] ${this.opts.model} ${this.isResumeConnect ? "resume" : "setup"} | wsOpen=${formatDurationMs(wsOpenMs)} | setup=${formatDurationMs(setupMs)} | total=${formatDurationMs(now - this.connectStartAt)}`,
        );
        this.ready = true;
        this.standby = false;
        this.retries = 0;
        this.opts.status(true);
        this.settle?.();
        this.settle = undefined;
        for (const frame of this.backlog.splice(0)) this.acceptFrame(frame.data, frame.rms);
        if (this.latestImage) this.screen = this.latestImage;
        this.flushPending();
      }
      if (msg.sessionResumptionUpdate?.newHandle) this.handle = msg.sessionResumptionUpdate.newHandle;
      if (msg.usageMetadata) this.opts.deps.onUsage?.({
        source: "live", model: this.opts.model, usage: msg.usageMetadata,
        responseMode: this.transcribe ? "TEXT" : "AUDIO_TRANSCRIBED",
      });
      if (msg.serverContent) this.receive(msg.serverContent);
      if (msg.goAway) this.opts.deps.log?.("Live connection expiring. Will reconnect on close.");
    });
    ws.on("close", (code, reason) => {
      if (this.socket !== ws || this.stopped) return;
      clearTimeout(this.timer);
      this.ready = false;
      this.socket = undefined;
      const message = "Live connection closed (" + code + "). " + reason.toString().slice(0,180);

      // Gemini closes idle/silence sockets after ~60s with 1008 "The operation was aborted."
      // Enter standby instead of killing Live or burning tokens on keepalive silence.
      const isIdleClose =
        !this.settle &&
        !this.speaking &&
        ((code === 1008 && /idle|inactiv|abort/i.test(message)) || code === 1000);
      if (isIdleClose) {
        if (this.partial && !this.handle) this.finishTurn();
        if (this.transcriptChunks.length > 0) this.flushTranscript();
        this.standby = true;
        this.retries = 0;
        this.opts.status(false);
        this.opts.deps.log?.("Live paused during silence — will resume automatically when speech starts.");
        return;
      }

      this.opts.status(false, message);
      if (this.settle || code === 1007 || (code === 1008 && !/idle|inactiv|abort/i.test(message)) || ++this.retries > 5) {
        this.fail(message);
        return;
      }
      if (this.partial && !this.handle) this.finishTurn();
      this.retry = setTimeout(() => this.connect(), Math.min(8000, 250 * 2 ** this.retries));
    });
  }

  private wake() {
    if (!this.standby || this.stopped) return;
    this.opts.deps.log?.("Speech/activity detected — resuming Live connection...");
    this.connect();
  }

  private fail(message: string) {
    if (this.settle) {
      this.settle(message);
      this.settle = undefined;
    } else this.opts.failed(message);
    this.stop(true);
  }

  private scheduleTranscriptFlush(delayMs: number) {
    if (this.transcriptTimer) clearTimeout(this.transcriptTimer);
    this.transcriptTimer = setTimeout(() => {
      this.transcriptTimer = undefined;
      this.flushTranscript();
    }, delayMs);
  }

  private flushTranscript() {
    if (this.transcriptTimer) {
      clearTimeout(this.transcriptTimer);
      this.transcriptTimer = undefined;
    }
    const combined = this.transcriptChunks
      .splice(0)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (!combined || isFiller(combined)) {
      this.speechEndAt = undefined;
      this.firstInputTranscriptAt = undefined;
      this.lastInputTranscriptAt = undefined;
      return;
    }
    const now = Date.now();
    const speechEndAt = this.speechEndAt;
    const lastTrAt = this.lastInputTranscriptAt;
    const transcriptMs =
      speechEndAt !== undefined && lastTrAt !== undefined && lastTrAt >= speechEndAt
        ? lastTrAt - speechEndAt
        : undefined;
    const coalesceMs = lastTrAt !== undefined ? Math.max(0, now - lastTrAt) : undefined;
    this.speechEndAt = undefined;
    this.firstInputTranscriptAt = undefined;
    this.lastInputTranscriptAt = undefined;
    this.opts.answers.enqueue({
      question: combined,
      timing: {
        source: "Transcribe→Answer",
        enqueuedAt: now,
        speechEndAt,
        transcriptMs,
        coalesceMs,
      },
    });
  }

  private receive(content: any) {
    const input = content.inputTranscription?.text?.trim();
    if (input) {
      const now = Date.now();
      if (this.firstInputTranscriptAt === undefined) {
        this.firstInputTranscriptAt = now;
      }
      this.lastInputTranscriptAt = now;
      if (this.transcribe) {
        if (isFiller(input) && this.transcriptChunks.length === 0) return;
        const last = this.transcriptChunks[this.transcriptChunks.length - 1];
        if (!last) {
          this.transcriptChunks.push(input);
        } else if (input === last) {
          // ignore duplicate
        } else if (input.toLowerCase().startsWith(last.toLowerCase())) {
          // Replace if API sent a cumulative transcript line
          this.transcriptChunks[this.transcriptChunks.length - 1] = input;
        } else {
          this.transcriptChunks.push(input);
        }
        const preview = this.transcriptChunks.join(" ").replace(/\s+/g, " ").trim();
        this.opts.deps.onInputTranscript?.(preview);
        // Wait for the utterance to finish instead of creating 2-4 separate Q tabs
        this.scheduleTranscriptFlush(this.speaking ? 1400 : 350);
        return;
      }
      if (!isFiller(input)) {
        this.opts.deps.onInputTranscript?.(input);
      }
    }
    if (this.transcribe) return;
    const text = content.outputTranscription?.text;
    if (text) {
      if (!this.partial) {
        const now = Date.now();
        this.firstOutputAt = now;
        const origin = this.turnOriginAt ?? this.speechEndAt ?? this.firstInputTranscriptAt;
        const ttftLabel =
          origin !== undefined && now >= origin
            ? `ttft=${formatDurationMs(now - origin)}`
            : "ttft=unknown";
        this.opts.deps.log?.(
          `[Timing][LiveWS] ${this.opts.model} firstToken | ${ttftLabel}`,
        );
        this.opts.deps.onTurnStart();
      }
      this.partial += text;
      this.opts.deps.onTextChunk(this.partial);
    }
    if (content.turnComplete || content.interrupted) this.finishTurn(Boolean(content.interrupted));
  }

  private finishTurn(interrupted = false) {
    const now = Date.now();
    const origin = this.turnOriginAt ?? this.speechEndAt ?? this.firstInputTranscriptAt;
    if (this.partial) {
      const sttMs =
        this.speechEndAt !== undefined &&
        this.firstInputTranscriptAt !== undefined &&
        this.firstInputTranscriptAt >= this.speechEndAt
          ? this.firstInputTranscriptAt - this.speechEndAt
          : undefined;
      const ttftMs =
        origin !== undefined && this.firstOutputAt !== undefined && this.firstOutputAt >= origin
          ? this.firstOutputAt - origin
          : undefined;
      const streamMs =
        this.firstOutputAt !== undefined ? now - this.firstOutputAt : 0;
      const totalMs = origin !== undefined ? now - origin : undefined;
      const parts = [
        sttMs !== undefined ? `stt=${formatDurationMs(sttMs)}` : "",
        ttftMs !== undefined ? `ttft=${formatDurationMs(ttftMs)}` : "",
        `stream=${formatDurationMs(streamMs)}`,
        totalMs !== undefined ? `total=${formatDurationMs(totalMs)}` : "",
        `out=${this.partial.length}ch`,
        interrupted ? "interrupted" : "",
      ].filter(Boolean);
      this.opts.deps.log?.(
        `[Timing][LiveWS] ${this.opts.model} turn | ${parts.join(" | ")}`,
      );
      this.opts.deps.onTurnComplete(this.partial);
    } else if (origin !== undefined) {
      this.opts.deps.log?.(
        `[Timing][LiveWS] ${this.opts.model} turn | empty (no outputTranscription) | elapsed=${formatDurationMs(now - origin)}${interrupted ? " | interrupted" : ""}`,
      );
    }
    this.partial = "";
    this.turnOriginAt = undefined;
    this.speechEndAt = undefined;
    this.firstInputTranscriptAt = undefined;
    this.lastInputTranscriptAt = undefined;
    this.firstOutputAt = undefined;
    this.flushPending();
  }

  private send(payload: object) {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(payload));
    return true;
  }

  private sendFrame(frame: Buffer) {
    this.send({realtimeInput:{audio:{mimeType:"audio/pcm;rate=16000",data:frame.toString("base64")}}});
  }

  acceptFrame(frame: Buffer, rms: number) {
    if (!this.ready) {
      if (this.standby && rms >= 0.008) {
        this.backlog.push({ data: frame, rms });
        this.wake();
        return;
      }
      if (!this.standby) {
        this.backlog.push({ data: frame, rms });
        if (this.backlog.length > 100) this.backlog.shift();
      } else {
        // Keep tiny pre-roll while in standby so first syllable isn't clipped on wake
        this.preRoll.push(frame);
        if (this.preRoll.length > 2) this.preRoll.shift();
      }
      return;
    }
    if (rms >= 0.008) {
      this.speaking = true;
      this.quiet = 0;
      if (this.transcriptTimer) {
        clearTimeout(this.transcriptTimer);
        this.transcriptTimer = undefined;
      }
      for (const pre of this.preRoll.splice(0)) this.sendFrame(pre);
    }
    if (!this.speaking) {
      this.preRoll.push(frame);
      if (this.preRoll.length > 2) this.preRoll.shift();
      return;
    }
    this.sendFrame(frame);
    const endPause = this.transcribe
      ? Math.max(10, this.opts.pauseFrames)
      : this.opts.pauseFrames + 2;
    if (rms < 0.008 && ++this.quiet >= endPause) {
      this.speaking = false;
      this.speechEndAt = Date.now();
      this.turnOriginAt = this.speechEndAt;
      this.send({realtimeInput:{audioStreamEnd:true}});
      if (this.transcribe && this.transcriptChunks.length > 0) {
        this.scheduleTranscriptFlush(350);
      }
    }
  }

  set screen(image: string | undefined) {
    if (this.transcribe) { this.opts.answers.screen = image; return; }
    this.latestImage = image;
    if (image && this.standby) { this.wake(); return; }
    if (image) this.send({realtimeInput:{video:{mimeType:"image/jpeg",data:image}}});
  }

  attach(id: string, parts: Part[]) {
    if (this.transcribe) {
      this.opts.answers.attach(id, parts);
      return true;
    }
    if (this.standby) this.wake();
    return this.send({clientContent:{turns:[{role:"user",parts}],turnComplete:false}});
  }
  remove(id: string) { this.opts.answers.remove(id); }

  enqueue(turn: Turn) {
    if (this.transcribe) return this.opts.answers.enqueue(turn);
    if (this.pending.length >= 8) return false;
    this.pending.push(turn);
    if (this.standby) { this.wake(); return true; }
    this.flushPending();
    return true;
  }

  private flushPending() {
    if (this.partial || !this.ready || !this.pending.length) return;
    const turn = this.pending.shift()!;
    const parts: Part[] = [];
    if (turn.image) parts.push({inlineData:{mimeType:"image/jpeg",data:turn.image}});
    if (turn.question) parts.push({text:turn.question});
    this.turnOriginAt = Date.now();
    this.firstOutputAt = undefined;
    this.send({clientContent:{turns:[{role:"user",parts}],turnComplete:true}});
  }

  preferences() {
    if (!this.transcribe) this.send({clientContent:{turns:[{role:"user",parts:[{text:this.opts.prompt()}]}],turnComplete:false}});
  }

  updateAnswerConfig(cfg: { thinkingLevel?: string; maxOutputTokens?: number }) {
    if (cfg.thinkingLevel) this.opts.answers.setThinkingLevel(cfg.thinkingLevel);
    if (cfg.maxOutputTokens !== undefined) this.opts.answers.setMaxTokens(cfg.maxOutputTokens);
  }

  private disconnect() {
    clearTimeout(this.timer);
    clearTimeout(this.retry);
    clearTimeout(this.transcriptTimer);
    this.transcriptTimer = undefined;
    this.transcriptChunks = [];
    this.ready = false;
    this.standby = false;
    const ws = this.socket;
    this.socket = undefined;
    ws?.close();
    this.handle = undefined;
    this.pending = [];
    this.preRoll = [];
    this.backlog = [];
    this.latestImage = undefined;
    this.partial = "";
    this.speaking = false;
    this.quiet = 0;
    this.speechEndAt = undefined;
    this.firstInputTranscriptAt = undefined;
    this.lastInputTranscriptAt = undefined;
    this.turnOriginAt = undefined;
    this.firstOutputAt = undefined;
  }
  reset() {
    this.opts.answers.reset();
    this.disconnect();
    this.retries = 0;
    this.opts.status(false);
    this.connect();
  }
  stop(silent = false) {
    if (this.stopped) return;
    this.stopped = true;
    this.settle?.("Live stopped");
    this.settle = undefined;
    if (this.partial) this.opts.deps.onTurnComplete(this.partial);
    this.disconnect();
    this.opts.answers.stop(silent);
  }
}
