import { GoogleGenerativeAI, type Part } from "@google/generative-ai";
import type { GeminiLiveDeps } from "./GeminiLiveHelper";
import { formatDurationMs } from "./TextLiveSession";

export const DIRECT_AUDIO_MODE_ID = "gemini-3.8-flash-direct";
export const DIRECT_AUDIO_API_MODEL = "gemini-3.8-flash";
export const DEFAULT_SILENCE_THRESHOLD = 0.008; // ~ -42 dBFS RMS

export interface OrderedAudioFrame {
  seq: number;
  timestampMs: number;
  data: Buffer;
  rms: number;
}

export interface DirectAudioMetrics {
  framesReceived: number;
  framesDuplicate: number;
  framesReordered: number;
  framesGapSkipped: number;
  utterancesSent: number;
  utterancesFailed: number;
  retriesAttempted: number;
  silenceThreshold: number;
}

interface Turn {
  question?: string;
  audio?: Buffer;
  audioDurationMs?: number;
  seqRange?: [number, number];
  timestampRange?: [number, number];
  image?: string;
  enqueuedAt?: number;
}

// AudioMixer outputs mono, 16 kHz, 16-bit signed little-endian PCM.
export function encodePcm16ToWavBase64(pcm: Buffer, sampleRate = 16000): string {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]).toString("base64");
}

function isRetryableNetworkError(err: any): boolean {
  const msg = String(err?.message || err || "").toLowerCase();
  const status = Number(err?.status ?? err?.code ?? 0);
  if ([408, 429, 500, 502, 503, 504].includes(status)) return true;
  if (/\[(?:408|429|500|502|503|504)[^\]]*\]/.test(msg)) return true;
  return (
    msg.includes("fetch failed") ||
    msg.includes("network") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("enotfound") ||
    msg.includes("eai_again") ||
    msg.includes("socket hang up") ||
    msg.includes("overloaded") ||
    msg.includes("temporarily unavailable") ||
    msg.includes("deadline exceeded")
  );
}

/**
 * Direct audio-input -> text-only-output session using the standard Gemini API
 * (`generateContentStream`) with `gemini-3.8-flash` (no Live WebSocket, no separate STT step).
 *
 * Guarantees:
 * - Strict frame ordering & deduplication via sequence number + timestamp
 * - VAD speech start/end detection with configurable RMS silence threshold & pre-roll
 * - Rolling multi-turn conversation context (separate from pinned CV/JD systemInstruction)
 * - Transient network failure retries with exponential backoff (never kills audio listener)
 * - Separate token usage accounting (`source: "direct-audio"`)
 */
export class StandardAudioSession {
  private readonly client: GoogleGenerativeAI;
  private readonly modelId: string;
  private readonly maxRetries: number;
  private readonly requestTimeoutMs: number;
  private readonly preRollMax: number;
  private readonly minVoicedFrames: number;
  private readonly maxUtteranceFrames: number;
  private readonly maxReorderWaitFrames = 3;

  private silenceThreshold: number;
  private pauseFrames: number;

  // Frame ordering & deduplication state
  private nextSeq = 1;
  private expectedSeq = 1;
  private highestQueuedSeq = 0;
  private seenSeqs = new Set<number>();
  private seenQueue: number[] = [];
  private reorderBuffer = new Map<number, OrderedAudioFrame>();

  // VAD & utterance accumulation state
  private preRoll: OrderedAudioFrame[] = [];
  private activeFrames: OrderedAudioFrame[] = [];
  private quietFrames = 0;
  private voicedFrames = 0;
  private isSpeaking = false;

  // Turn queue & conversation context
  private queue: Turn[] = [];
  private history: Array<{ role: "user" | "model"; text: string }> = [];
  private references = new Map<string, Part[]>();
  private currentAbort?: AbortController;
  private isStreamingTurn = false;
  private stopped = false;

  // Telemetry
  private metrics: DirectAudioMetrics;
  public screen?: string;

  constructor(
    private deps: GeminiLiveDeps,
    apiKey: string,
    private systemPrompt: () => string,
    options?: {
      modelId?: string;
      pauseFrames?: number;
      maxTokens?: number;
      thinking?: string;
      silenceThreshold?: number;
      preRollFrames?: number;
      minVoicedFrames?: number;
      maxUtteranceFrames?: number;
      maxRetries?: number;
      requestTimeoutMs?: number;
    },
  ) {
    this.client = new GoogleGenerativeAI(apiKey);
    this.modelId = options?.modelId || DIRECT_AUDIO_API_MODEL;
    this.pauseFrames = Math.max(6, options?.pauseFrames ?? 18);
    this.maxTokens = Math.min(8000, Math.max(500, options?.maxTokens ?? 1500));
    this.thinking = options?.thinking || "medium";
    this.silenceThreshold = this.clampThreshold(
      options?.silenceThreshold ?? DEFAULT_SILENCE_THRESHOLD,
    );
    this.preRollMax = Math.max(1, Math.min(8, options?.preRollFrames ?? 3));
    this.minVoicedFrames = Math.max(1, options?.minVoicedFrames ?? 3);
    this.maxUtteranceFrames = Math.max(50, options?.maxUtteranceFrames ?? 900);
    this.maxRetries = Math.max(0, options?.maxRetries ?? 2);
    this.requestTimeoutMs = Math.max(5000, options?.requestTimeoutMs ?? 60000);
    this.metrics = {
      framesReceived: 0,
      framesDuplicate: 0,
      framesReordered: 0,
      framesGapSkipped: 0,
      utterancesSent: 0,
      utterancesFailed: 0,
      retriesAttempted: 0,
      silenceThreshold: this.silenceThreshold,
    };
  }

  private maxTokens: number;
  private thinking: string;

  private clampThreshold(value: number): number {
    if (!Number.isFinite(value)) return DEFAULT_SILENCE_THRESHOLD;
    return Math.round(Math.max(0.002, Math.min(0.05, value)) * 10000) / 10000;
  }

  public setSilenceThreshold(value: number): void {
    this.silenceThreshold = this.clampThreshold(value);
    this.metrics.silenceThreshold = this.silenceThreshold;
    this.deps.log?.(
      `[DirectAudio] Silence threshold updated to ${this.silenceThreshold}`,
    );
  }

  public setPauseFrames(frames: number): void {
    this.pauseFrames = Math.max(6, frames);
  }

  public setThinkingLevel(level: string): void {
    if (!level) return;
    this.thinking = level;
  }

  public setMaxTokens(tokens: number): void {
    if (!Number.isFinite(tokens)) return;
    this.maxTokens = Math.min(8000, Math.max(500, Math.round(tokens)));
  }

  public getMetrics(): DirectAudioMetrics {
    return { ...this.metrics };
  }

  public attach(id: string, parts: Part[]): boolean {
    this.references.set(id, parts);
    return true;
  }

  public remove(id: string): void {
    this.references.delete(id);
  }

  /**
   * Drop-in compatibility with GeminiLiveHelper's raw 100ms frame loop.
   * Assigns monotonic sequence number & timestamp before ordering/VAD.
   */
  public acceptFrame(frame: Buffer, rms: number, timestampMs = Date.now()): void {
    const seq = this.nextSeq++;
    this.acceptOrderedFrame({ seq, timestampMs, data: frame, rms });
  }

  /**
   * Accepts an explicitly sequenced & timestamped audio frame.
   * Deduplicates by `seq`, reorders minor out-of-order arrivals, and never
   * emits duplicate speech segments.
   */
  public acceptOrderedFrame(frame: OrderedAudioFrame): void {
    if (this.stopped || !frame?.data || frame.data.length === 0) return;
    this.metrics.framesReceived++;

    if (frame.seq < this.expectedSeq || this.seenSeqs.has(frame.seq)) {
      this.metrics.framesDuplicate++;
      return;
    }

    this.markSeen(frame.seq);
    if (frame.seq > this.highestQueuedSeq) {
      this.highestQueuedSeq = frame.seq;
    }

    if (frame.seq === this.expectedSeq) {
      this.processOrderedFrame(frame);
      this.expectedSeq++;
      this.drainReorderBuffer();
      return;
    }

    // Arrived ahead of expectedSeq — hold briefly for missing earlier frame
    this.metrics.framesReordered++;
    this.reorderBuffer.set(frame.seq, frame);

    // If the gap exceeds our wait window, advance so audio never stalls indefinitely
    if (this.reorderBuffer.size > this.maxReorderWaitFrames) {
      const sortedSeqs = Array.from(this.reorderBuffer.keys()).sort(
        (a, b) => a - b,
      );
      const next = sortedSeqs[0];
      if (next > this.expectedSeq) {
        this.metrics.framesGapSkipped += next - this.expectedSeq;
        this.expectedSeq = next;
      }
      this.drainReorderBuffer();
    }
  }

  private markSeen(seq: number): void {
    this.seenSeqs.add(seq);
    this.seenQueue.push(seq);
    if (this.seenQueue.length > 2048) {
      const oldest = this.seenQueue.shift();
      if (oldest !== undefined) this.seenSeqs.delete(oldest);
    }
  }

  private drainReorderBuffer(): void {
    while (this.reorderBuffer.has(this.expectedSeq)) {
      const next = this.reorderBuffer.get(this.expectedSeq)!;
      this.reorderBuffer.delete(this.expectedSeq);
      this.processOrderedFrame(next);
      this.expectedSeq++;
    }
  }

  private processOrderedFrame(frame: OrderedAudioFrame): void {
    const isVoice = frame.rms >= this.silenceThreshold;

    if (isVoice) {
      if (!this.isSpeaking) {
        this.isSpeaking = true;
        this.activeFrames = [...this.preRoll];
        this.preRoll = [];
        this.voicedFrames = 0;
        this.quietFrames = 0;
      }
      this.voicedFrames++;
      this.quietFrames = 0;
      this.activeFrames.push(frame);
    } else if (!this.isSpeaking) {
      this.preRoll.push(frame);
      if (this.preRoll.length > this.preRollMax) {
        this.preRoll.shift();
      }
      return;
    } else {
      this.quietFrames++;
      this.activeFrames.push(frame);
    }

    const reachedEnd =
      this.quietFrames >= this.pauseFrames ||
      this.activeFrames.length >= this.maxUtteranceFrames;
    if (!reachedEnd) return;

    this.flushUtterance();
  }

  /**
   * Flush the current accumulated speech segment (also called on stop if user spoke).
   */
  public flushUtterance(): void {
    if (this.activeFrames.length === 0) {
      this.isSpeaking = false;
      this.quietFrames = 0;
      this.voicedFrames = 0;
      return;
    }

    const trailingTrim = Math.max(0, this.quietFrames - 2);
    const keepCount = Math.max(0, this.activeFrames.length - trailingTrim);
    const selected = this.activeFrames.slice(0, keepCount);
    const voiced = this.voicedFrames;

    this.activeFrames = [];
    this.isSpeaking = false;
    this.quietFrames = 0;
    this.voicedFrames = 0;

    if (voiced < this.minVoicedFrames || selected.length === 0) {
      return;
    }

    // Strict final sort by (seq, timestampMs) guarantees chronological order
    selected.sort((a, b) => a.seq - b.seq || a.timestampMs - b.timestampMs);
    const deduped: OrderedAudioFrame[] = [];
    let prevSeq = -1;
    for (const f of selected) {
      if (f.seq === prevSeq) continue;
      prevSeq = f.seq;
      deduped.push(f);
    }
    if (deduped.length === 0) return;

    const pcm = Buffer.concat(deduped.map((f) => f.data));
    const first = deduped[0];
    const last = deduped[deduped.length - 1];
    const durationMs = Math.round((pcm.length / 32000) * 1000);

    this.deps.log?.(
      `[DirectAudio] Utterance ready (seq=${first.seq}..${last.seq}, ${deduped.length} frames, ${durationMs}ms, voiced=${voiced})`,
    );

    this.enqueue({
      audio: pcm,
      audioDurationMs: durationMs,
      seqRange: [first.seq, last.seq],
      timestampRange: [first.timestampMs, last.timestampMs],
    });
  }

  public enqueue(turn: Turn): boolean {
    if (this.stopped) return false;
    if (this.queue.length >= 8) {
      this.deps.log?.("[DirectAudio] Queue full — skipped oldest pending input.");
      this.queue.shift();
    }
    this.queue.push({
      ...turn,
      image: turn.image ?? this.screen,
      enqueuedAt: turn.enqueuedAt ?? Date.now(),
    });
    this.runNext();
    return true;
  }

  public reset(): void {
    this.currentAbort?.abort();
    this.currentAbort = undefined;
    this.queue = [];
    this.history = [];
    this.preRoll = [];
    this.activeFrames = [];
    this.reorderBuffer.clear();
    this.seenSeqs.clear();
    this.seenQueue = [];
    this.nextSeq = 1;
    this.expectedSeq = 1;
    this.highestQueuedSeq = 0;
    this.quietFrames = 0;
    this.voicedFrames = 0;
    this.isSpeaking = false;
    this.screen = undefined;
    this.references.clear();
    this.isStreamingTurn = false;
  }

  public stop(silent = false): void {
    this.stopped = true;
    const wasStreaming = this.isStreamingTurn;
    this.reset();
    if (wasStreaming && !silent) {
      this.deps.onError("Direct Audio session stopped.");
    }
  }

  private async runNext(): Promise<void> {
    if (this.stopped || this.currentAbort) return;
    const turn = this.queue.shift();
    if (!turn) return;

    const controller = new AbortController();
    this.currentAbort = controller;
    let emittedAnyText = false;
    const runStartAt = Date.now();
    const queueMs = runStartAt - (turn.enqueuedAt ?? runStartAt);
    let retriesUsed = 0;
    let backoffTotalMs = 0;

    try {
      const answer = await this.executeWithRetry(
        turn,
        queueMs,
        controller.signal,
        () => {
          emittedAnyText = true;
        },
        (backoffMs) => {
          retriesUsed++;
          backoffTotalMs += backoffMs;
        },
      );

      if (this.currentAbort !== controller || controller.signal.aborted) return;

      const trimmed = answer.trim();
      if (/^\[?skip\]?[.!]?$/i.test(trimmed) || !trimmed) {
        return;
      }

      const userSummary = turn.question
        ? turn.question
        : `[Spoken audio utterance${turn.audioDurationMs ? ` (${(turn.audioDurationMs / 1000).toFixed(1)}s)` : ""}]`;
      this.history.push({ role: "user", text: userSummary });
      this.history.push({ role: "model", text: trimmed });
      this.trimHistory();

      this.metrics.utterancesSent++;
      this.deps.onTurnComplete(trimmed);
    } catch (err: any) {
      if (this.currentAbort !== controller || controller.signal.aborted) return;
      this.metrics.utterancesFailed++;
      const message =
        err?.message || "Direct audio request failed. Listener stays active.";
      const clipPart = turn.audioDurationMs
        ? `clip=${formatDurationMs(turn.audioDurationMs)} | `
        : "";
      const retryPart =
        retriesUsed > 0
          ? ` | retries=${retriesUsed} (backoff=${formatDurationMs(backoffTotalMs)})`
          : "";
      this.deps.log?.(
        `[Timing][DirectAudio] FAIL | ${this.modelId} | ${clipPart}queue=${formatDurationMs(queueMs)} | total=${formatDurationMs(Date.now() - runStartAt)}${retryPart} | ${message}${emittedAnyText ? " (partial stream received)" : ""}`,
      );
      this.deps.onError(message);
    } finally {
      if (this.currentAbort === controller) {
        this.currentAbort = undefined;
        this.isStreamingTurn = false;
        this.runNext();
      }
    }
  }

  private trimHistory(): void {
    // Keep up to last 6 Q&A pairs (12 messages) and <= 16k chars
    if (this.history.length > 12) {
      this.history = this.history.slice(-12);
    }
    let totalChars = this.history.reduce((n, m) => n + m.text.length, 0);
    while (totalChars > 16000 && this.history.length > 2) {
      const removed = this.history.shift();
      if (removed) totalChars -= removed.text.length;
    }
  }

  private async executeWithRetry(
    turn: Turn,
    queueMs: number,
    outerSignal: AbortSignal,
    onFirstText: () => void,
    onRetry: (backoffMs: number) => void,
  ): Promise<string> {
    let lastError: any;
    let totalBackoffMs = 0;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      outerSignal.throwIfAborted();
      let streamedAny = false;

      const attemptController = new AbortController();
      const onOuterAbort = () => attemptController.abort(outerSignal.reason);
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
      const timer = setTimeout(
        () => attemptController.abort(new Error("Direct audio request timed out.")),
        this.requestTimeoutMs,
      );

      try {
        const answer = await this.streamTurn(
          turn,
          queueMs,
          attempt,
          totalBackoffMs,
          attemptController.signal,
          () => {
            streamedAny = true;
            onFirstText();
          },
        );
        return answer;
      } catch (err: any) {
        lastError = err;
        if (outerSignal.aborted) throw err;

        const canRetry =
          !streamedAny &&
          attempt < this.maxRetries &&
          isRetryableNetworkError(err);
        if (!canRetry) {
          throw err;
        }

        this.metrics.retriesAttempted++;
        const delayMs = 500 * Math.pow(3, attempt); // 500ms, 1500ms
        totalBackoffMs += delayMs;
        onRetry(delayMs);
        this.deps.log?.(
          `[DirectAudio] Transient failure (${err?.message || err}) — retrying attempt ${attempt + 2}/${this.maxRetries + 1} in ${delayMs}ms`,
        );
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, delayMs);
          outerSignal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(outerSignal.reason || new Error("Aborted"));
            },
            { once: true },
          );
        });
      } finally {
        clearTimeout(timer);
        outerSignal.removeEventListener("abort", onOuterAbort);
      }
    }

    throw lastError;
  }

  private buildThinkingLevel(): string {
    const raw = (this.thinking || "medium").toUpperCase();
    // Per official Gemini 3.8 Flash docs: LOW, MEDIUM, HIGH, XHIGH are supported;
    // MINIMAL returns HTTP 400.
    if (["LOW", "MEDIUM", "HIGH", "XHIGH"].includes(raw)) return raw;
    return "LOW";
  }

  private async streamTurn(
    turn: Turn,
    queueMs: number,
    attempt: number,
    backoffMs: number,
    signal: AbortSignal,
    onFirstText: () => void,
  ): Promise<string> {
    const prepStart = Date.now();
    const generationConfig: Record<string, any> = {
      responseModalities: ["TEXT"],
      maxOutputTokens: this.maxTokens,
      thinkingConfig: {
        thinkingLevel: this.buildThinkingLevel(),
      },
    };

    const model = this.client.getGenerativeModel({
      model: this.modelId,
      generationConfig,
      systemInstruction: this.systemPrompt(),
    });

    const parts: Part[] = [];
    for (const refParts of this.references.values()) {
      parts.push(...refParts);
    }

    if (this.history.length > 0) {
      const ctx = this.history
        .map((m) => `${m.role === "user" ? "Question" : "Answer"}: ${m.text}`)
        .join("\n\n");
      parts.push({
        text: `Recent conversation context:\n${ctx}\n\nRespond to the NEW input below:`,
      });
    }

    if (turn.image) {
      parts.push({
        inlineData: { mimeType: "image/jpeg", data: turn.image },
      });
    }

    let wavBytes = 0;
    let encodeMs = 0;
    if (turn.audio) {
      const encStart = Date.now();
      const wavBase64 = encodePcm16ToWavBase64(turn.audio);
      encodeMs = Date.now() - encStart;
      wavBytes = Math.round((wavBase64.length * 3) / 4);
      parts.push({
        inlineData: {
          mimeType: "audio/wav",
          data: wavBase64,
        },
      });
      parts.push({
        text:
          turn.question ||
          "Listen carefully to this spoken interview audio (any language; answer in English). If it is ONLY silence, background noise, a greeting, or filler ('mhm', 'okay', 'yeah') with NO question or instruction, reply with the single word SKIP. Otherwise answer directly as text only following the interview instructions.",
      });
    } else if (turn.question) {
      parts.push({ text: turn.question });
    }
    const prepMs = Date.now() - prepStart;

    const reqStart = Date.now();
    const result = await model.generateContentStream(parts, { signal });
    const openMs = Date.now() - reqStart;
    void result.response.catch(() => {});

    let answer = "";
    let usage: any;
    let notifiedStart = false;
    let firstRawChunkAt: number | undefined;
    let firstTextAt: number | undefined;

    for await (const chunk of result.stream) {
      signal.throwIfAborted();
      if ((chunk as any).usageMetadata) {
        usage = (chunk as any).usageMetadata;
      }
      for (const part of chunk.candidates?.[0]?.content?.parts || []) {
        if (part.text && !("thought" in part && part.thought)) {
          if (firstRawChunkAt === undefined) firstRawChunkAt = Date.now();
          const next = answer + part.text;
          // Suppress premature UI turn-start if the model only returns "SKIP"
          if (!notifiedStart && next.trim().length > 0) {
            if (/^\[?s(?:k(?:i(?:p)?)?)?$/i.test(next.trim())) {
              answer = next;
              continue;
            }
            notifiedStart = true;
            firstTextAt = Date.now();
            this.isStreamingTurn = true;
            onFirstText();
            this.deps.onTurnStart();
          }
          answer = next;
          if (notifiedStart) {
            this.deps.onTextChunk(answer);
          }
        }
      }
    }

    signal.throwIfAborted();
    const doneAt = Date.now();
    const trimmed = answer.trim();
    const isSkip = /^\[?skip\]?[.!]?$/i.test(trimmed) || !trimmed;
    const effectiveFirstAt = firstTextAt ?? firstRawChunkAt;
    const ttftMs = effectiveFirstAt !== undefined ? effectiveFirstAt - reqStart : doneAt - reqStart;
    const streamMs = effectiveFirstAt !== undefined ? doneAt - effectiveFirstAt : 0;
    const totalMs = doneAt - (turn.enqueuedAt ?? prepStart);
    const clipInfo = turn.audioDurationMs
      ? `clip=${formatDurationMs(turn.audioDurationMs)} (${Math.max(1, Math.round(wavBytes / 1024))}KB)`
      : "text";
    const retryInfo =
      attempt > 0
        ? `retries=${attempt} (backoff=${formatDurationMs(backoffMs)})`
        : "";
    const effectiveThinking = this.buildThinkingLevel();
    const timingParts = [
      clipInfo,
      `think=${effectiveThinking.toLowerCase()}`,
      `queue=${formatDurationMs(queueMs)}`,
      turn.audio ? `encode=${formatDurationMs(encodeMs)}` : "",
      `prep=${formatDurationMs(prepMs)}`,
      `open=${formatDurationMs(openMs)}`,
      `ttft=${formatDurationMs(ttftMs)}`,
      `stream=${formatDurationMs(streamMs)}`,
      retryInfo,
      `total=${formatDurationMs(totalMs)}`,
      isSkip ? "SKIP" : `out=${trimmed.length}ch`,
    ].filter(Boolean);
    this.deps.log?.(
      `[Timing][DirectAudio] ${this.modelId} | ${timingParts.join(" | ")}`,
    );

    if (usage) {
      const thoughtTok = Number(usage.thoughtsTokenCount ?? 0) || 0;
      const thoughtPart = thoughtTok > 0 ? `, thought=${thoughtTok}` : "";
      this.deps.log?.(
        `[DirectAudio] Tokens (${this.modelId}): in=${usage.promptTokenCount ?? "?"}, out=${usage.candidatesTokenCount ?? "?"}${thoughtPart}, total=${usage.totalTokenCount ?? "?"}`,
      );
      this.deps.onUsage?.({
        source: "direct-audio",
        model: this.modelId,
        responseMode: "TEXT",
        usage,
      });
    }

    if (turn.audio && !isSkip) {
      this.deps.onInputTranscript?.(
        `Voice (${((turn.audioDurationMs || 0) / 1000).toFixed(1)}s • ${this.modelId})`,
      );
    }

    return answer;
  }
}
