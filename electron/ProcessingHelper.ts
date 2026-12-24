import type { AudioRecording } from "./AudioHelper";
import { GoogleGenerativeAI, type Part } from "@google/generative-ai";
import { FileReferenceHelper } from "./FileReferenceHelper";
import { IProcessingHelperDeps, logToFile, recordUsage } from "./main";
import { ScreenshotHelper } from "./ScreenshotHelper";
import fs from "node:fs";
import process from "process";

interface ConversationTurn {
  role: "user" | "model";
  text: string;
}

type RequestKind = "text" | "audio" | "screenshot" | "extra";
const REQUEST_TIMEOUT_MS = 60_000;
const ENGLISH_ONLY = "Respond in English only, regardless of the language used in the audio or question. Understand multilingual input. Preserve code syntax, identifiers and proper names.";

// Bound the caller's wait even when a local helper or stream ignores cancellation.
async function withDeadline<T>(controller: AbortController, work: () => Promise<T>): Promise<T> {
  const { signal } = controller;
  const timer = setTimeout(() => {
    controller.abort(new Error("Request timed out after 60 seconds. Please try again."));
  }, REQUEST_TIMEOUT_MS);
  let rejectAbort: (reason: Error) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const onAbort = () => rejectAbort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([aborted, work()]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

export class ProcessingHelper {
  private deps: IProcessingHelperDeps;
  private screenshotHelper: ScreenshotHelper;
  private activeRequest: AbortController | null = null;
  private activeSummary: AbortController | null = null;
  private lastResponseText: string = "";
  private conversationSummary: string = "";
  private conversationHistory: ConversationTurn[] = [];
  // Trigger background summarization at ~30k tokens
  private readonly SUMMARY_TRIGGER_TOKENS = 30000;
  private readonly MIN_TURNS_TO_SUMMARIZE = 6;
  private readonly KEEP_RECENT_TURNS = 2; // Keep latest Q&A pair verbatim

  constructor(deps: IProcessingHelperDeps) {
    this.deps = deps;
    this.screenshotHelper = deps.getScreenshotHelper();
  }

  private estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }

  private getHistoryTokens(): number {
    let chars = this.conversationSummary.length;
    for (const t of this.conversationHistory) {
      chars += t.text.length;
    }
    return Math.ceil(chars / 4);
  }

  private pushHistory(role: "user" | "model", text: string): void {
    const clean = text.trim();
    if (!clean) return;
    this.conversationHistory.push({
      role,
      text: clean.slice(0, 24000),
    });
    // Kick off non-blocking background summarization once history hits ~30k tokens
    if (
      this.getHistoryTokens() >= this.SUMMARY_TRIGGER_TOKENS &&
      this.conversationHistory.length >= this.MIN_TURNS_TO_SUMMARIZE
    ) {
      this.summarizeOlderHistoryInBackground();
    }
  }

  private summarizeOlderHistoryInBackground(): void {
    if (this.activeSummary) return;
    const apiKey = process.env.API_KEY;
    if (!apiKey) return;

    const cutIndex = Math.max(
      0,
      this.conversationHistory.length - this.KEEP_RECENT_TURNS,
    );
    if (cutIndex === 0) return;

    const olderTurns = this.conversationHistory.slice(0, cutIndex);
    const oldTokens = this.getHistoryTokens();
    const prevSummary = this.conversationSummary;
    const controller = new AbortController();
    this.activeSummary = controller;

    logToFile(
      `[Memory] History reached ~${oldTokens} tok — summarizing ${olderTurns.length} older turns in background...`,
      "api",
    );

    const olderTranscript = olderTurns
      .map(
        (t) =>
          `${t.role === "user" ? "Candidate/Question" : "Assistant Answer"}:\n${t.text}`,
      )
      .join("\n\n---\n\n");

    const summaryPrompt = [
      `Summarize the older portion of this live technical interview conversation into a compact, high-density memory block so the AI can continue accurately in a fresh session without losing context.`,
      ``,
      `## Rules`,
      `- Target length: 350-500 words max (strictly concise — no fluff, no greetings, no repetition).`,
      `- Preserve exact technical facts verbatim: problem names, constraints, programming language (default Java), function signatures, variable names, data structures, exact numbers/final answers, error messages, and Time/Space Big-O.`,
      `- If a reference file or resume fact was discussed, keep only the specific facts mentioned.`,
      `- Drop long boilerplate code and verbose explanations; keep only the core approach, key optimization insight, and final result.`,
      `- If a Previous Summary is provided, merge it cleanly so important earlier facts are NOT lost.`,
      ``,
      `## Output Format (Markdown)`,
      `### Active Topic / Problem`,
      `- 1-2 lines: current question, constraints, and status (solved / debugging / follow-up).`,
      ``,
      `### Earlier Questions & Final Decisions`,
      `- One bullet per question: [Topic] Key idea / final answer / Time & Space Big-O / tricky edge case.`,
      ``,
      `### Exact Technical Facts to Remember`,
      `- Signatures, variable names, bugs already fixed, or candidate/project/resume facts mentioned.`,
      ``,
      `### Open Twists / Preferences`,
      `- Any pending requirement or preference from the interviewer (e.g., "wants O(1) space", "Java only", "next section is system design").`,
      prevSummary ? `\n## Previous Summary\n${prevSummary}\n` : "",
      `\n## Older Turns to Summarize\n${olderTranscript}`,
    ].join("\n");

    // Run asynchronously so the current & next turn experience zero blocking delay
    (async () => {
      try {
        const genAI = new GoogleGenerativeAI(apiKey);
        const generationConfig = { responseModalities: ["TEXT"], maxOutputTokens: 2048 };
        const summaryModel = genAI.getGenerativeModel({
          generationConfig,
          model: "models/gemini-3.5-flash-lite",
        });
        const res = await withDeadline(controller, () =>
          summaryModel.generateContent(summaryPrompt, { signal: controller.signal }),
        );
        if (this.activeSummary !== controller) return;
        this.logUsage("Summary", res.response.usageMetadata, "gemini-3.5-flash-lite");
        const summaryText = res.response.text()?.trim();
        if (summaryText) {
          this.conversationSummary = summaryText;
          // Drop only the turns we actually summarized (keeps any newer turns added during the call)
          this.conversationHistory = this.conversationHistory.slice(cutIndex);
          const newTokens = this.getHistoryTokens();
          logToFile(
            `[Memory] Summarized ~${oldTokens} tok -> ~${newTokens} tok (summary=${this.estimateTokens(summaryText)} tok, kept ${this.conversationHistory.length} recent turns verbatim)`,
            "api",
          );
        }
      } catch (err: any) {
        if (this.activeSummary !== controller) return;
        logToFile(
          `[Memory] [WARN] Background summarization failed: ${err.message || err}`,
          "warn",
        );
      } finally {
        if (this.activeSummary === controller) this.activeSummary = null;
      }
    })();
  }

  private formatHistoryContext(): string {
    const sections: string[] = [];
    if (this.conversationSummary) {
      sections.push(`## Earlier Session Summary\n${this.conversationSummary}`);
    }
    if (this.conversationHistory.length > 0) {
      const recent = this.conversationHistory
        .map(
          (t) =>
            `${t.role === "user" ? "Candidate/Question" : "Previous Assistant Answer"}:\n${t.text}`,
        )
        .join("\n\n---\n\n");
      sections.push(`## Recent Verbatim Turns\n${recent}`);
    }
    return sections.join("\n\n===\n\n");
  }

  private async getRefFileParts(apiKey: string, signal: AbortSignal): Promise<{
    parts: Array<{ fileData: { fileUri: string; mimeType: string } }>;
    names: string[];
  }> {
    const helper: FileReferenceHelper | null =
      this.deps.getFileReferenceHelper?.() || null;
    if (!helper || helper.getEnabledCount() === 0) {
      return { parts: [], names: [] };
    }
    return helper.getEnabledFileParts(apiKey, signal);
  }

  /**
   * Extract visible answer text from a streamed Gemini chunk while filtering out
   * hidden thinking summary parts (`part.thought === true`) on Gemini 3.x models.
   */
  private extractVisibleText(chunk: any): string {
    try {
      const candidates = chunk?.candidates;
      if (Array.isArray(candidates) && candidates.length > 0) {
        const parts = candidates[0]?.content?.parts;
        if (Array.isArray(parts)) {
          return parts
            .filter(
              (p: any) =>
                typeof p?.text === "string" && p.text.length > 0 && !p.thought,
            )
            .map((p: any) => p.text)
            .join("");
        }
      }
      return typeof chunk?.text === "function" ? chunk.text() : "";
    } catch {
      return "";
    }
  }

  private buildModelConfig(model: string): any {
    const geminiModelId = model.startsWith("gemini-")
      ? `models/${model}`
      : model;
    const modelConfig: any = { model: geminiModelId };

    const isGemini4 =
      model.includes("gemini-4-carbon") ||
      model.includes("gemini-4-neon") ||
      model.includes("gemini-4-hydrogen");
    const isHelium = model.includes("gemini-helium");
    const isGemini3 = model.includes("gemini-3");

    if (isGemini4 || isHelium || isGemini3) {
      let lvl = (process.env.THINKING_LEVEL || "medium").toLowerCase();
      // Per official docs: MINIMAL is supported on Helium (not Carbon/Neon/Hydrogen);
      // XHIGH is supported on Carbon/Neon/Hydrogen (not Helium / 3.x).
      if (isGemini4 && lvl === "minimal") lvl = "low";
      if (!isGemini4 && lvl === "xhigh") lvl = "high";
      if (!["minimal", "low", "medium", "high", "xhigh"].includes(lvl)) {
        lvl = isGemini4 ? "high" : "medium";
      }
      modelConfig.generationConfig = {
        thinkingConfig: {
          thinkingLevel: lvl.toUpperCase(),
        },
      };
    }

    const rawMax = Number(process.env.MAX_OUTPUT_TOKENS || 1500);
    const maxOutputTokens = Math.max(
      500,
      Math.min(8000, Math.round((Number.isFinite(rawMax) ? rawMax : 1500) / 500) * 500),
    );
    modelConfig.generationConfig = {
      ...(modelConfig.generationConfig || {}),
      responseModalities: ["TEXT"],
      maxOutputTokens,
    };

    return modelConfig;
  }

  private logUsage(label: string, usage: any, model?: string): void {
    if (!usage) return;
    logToFile(
      `[API] ${label} tokens: in=${usage.promptTokenCount ?? "?"}, out=${usage.candidatesTokenCount ?? "?"}, total=${usage.totalTokenCount ?? "?"}`,
      "api",
    );
    recordUsage({
      source: "api",
      model: model || process.env.MODEL || "gemini-3.5-flash-lite",
      usage,
    });
  }


  public async askFollowUpText(question: string, previousResponse?: string) {
    if (!question.trim()) return { success: false, error: "Question cannot be empty" };
    return this.runRequest("text", question.trim(), previousResponse);
  }

  public async processScreenshots(): Promise<void> {
    await this.runRequest(this.deps.getView() === "initial" ? "screenshot" : "extra");
  }

  public async processAudioOnly(): Promise<void> {
    await this.runRequest("audio");
  }

  private async runRequest(kind: RequestKind, question = "", previousResponse?: string) {
    if (this.activeRequest) return { success: false, error: "Already processing a request" };
    const win = this.deps.getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return { success: false, error: "Window unavailable" };

    const controller = new AbortController();
    const { signal } = controller;
    const extra = kind === "extra";
    const events = this.deps.PROCESSING_EVENTS;
    this.activeRequest = controller;
    try {
      if (kind === "text") this.deps.setView("response");
      win.webContents.send(extra ? events.FOLLOW_UP_START : events.INITIAL_START);
      const result = await withDeadline(controller, () =>
        this.generateAnswer(kind, question, previousResponse, signal, (response) => {
          if (win.isDestroyed() || win.webContents.isDestroyed()) throw new Error("Window closed");
          win.webContents.send(extra ? events.FOLLOW_UP_CHUNK : events.RESPONSE_CHUNK, { response });
        }),
      );
      signal.throwIfAborted();
      if (win.isDestroyed() || win.webContents.isDestroyed()) throw new Error("Window closed");
      const { response, historyQuestion, recordingPath } = result;
      this.lastResponseText = response;
      if (historyQuestion) {
        this.pushHistory("user", historyQuestion);
        this.pushHistory("model", response);
      }
      if (kind === "screenshot") this.screenshotHelper.clearExtraScreenshotQueue();
      if (recordingPath && kind !== "audio") this.deps.getAudioHelper()?.cleanupRecording(recordingPath);
      if (extra) this.deps.setHasFollowedUp(true);
      else this.deps.setView("response");
      win.webContents.send(extra ? events.FOLLOW_UP_SUCCESS : events.RESPONSE_SUCCESS, { response });
      return { success: true };
    } catch (error: any) {
      // Reset may have already started a new request. Never publish stale events.
      if (this.activeRequest !== controller) return { success: false, error: "Request canceled" };
      const message = signal.reason?.message || error?.message || "Request failed. Please try again.";
      controller.abort();
      logToFile(`[API] [ERROR] ${kind} request failed: ${message}`, "error");
      if (extra) this.deps.setHasFollowedUp(false);
      else if (kind !== "text") this.deps.setView("initial");
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(extra ? events.FOLLOW_UP_ERROR : events.INITIAL_RESPONSE_ERROR, message);
      }
      return { success: false, error: message };
    } finally {
      if (this.activeRequest === controller) this.activeRequest = null;
    }
  }

  private async generateAnswer(
    kind: RequestKind,
    question: string,
    previousResponse: string | undefined,
    signal: AbortSignal,
    emitChunk: (response: string) => void,
  ) {
    const apiKey = process.env.API_KEY;
    if (!apiKey) throw new Error("API key not found. Please set your API key in settings.");
    const model = await this.deps.getConfiguredModel();
    signal.throwIfAborted();
    const parts: Part[] = [];
    if (kind !== "audio") {
      const queue = this.screenshotHelper.getScreenshotQueue();
      const paths = kind === "extra"
        ? [...queue, ...this.screenshotHelper.getExtraScreenshotQueue()]
        : kind === "text" ? queue.slice(-1).filter(path => fs.existsSync(path)) : queue;
      for (const path of paths) {
        const data = await fs.promises.readFile(path, { encoding: "base64", signal });
        signal.throwIfAborted();
        parts.push({ inlineData: { mimeType: "image/png", data } });
      }
    }
    signal.throwIfAborted();
    const refFiles = await this.getRefFileParts(apiKey, signal);
    signal.throwIfAborted();
    parts.push(...refFiles.parts);

    const audio = kind === "text" ? null : this.deps.getAudioHelper();
    const recording = audio?.hasPendingAudio() ? audio.getLatestRecording() : null;
    let recordingPath: string | undefined;
    if (audio && recording) {
      const path = await audio.saveCurrentRecordingForProcessing();
      signal.throwIfAborted();
      if (path) {
        const data = await audio.getAudioBase64(path);
        signal.throwIfAborted();
        if (data) {
          parts.push({ inlineData: { mimeType: "audio/wav", data } });
          recordingPath = path;
        }
      }
    }

    let prompt: string;
    let historyQuestion: string | undefined;
    if (kind === "text") {
      prompt = this.textPrompt(question, previousResponse, refFiles.names);
      historyQuestion = question;
    } else if (kind === "audio") {
      if (!recording || !recordingPath) throw new Error("No audio recording available. Start recording first.");
      prompt = this.audioPrompt(recording);
    } else if (kind === "extra") {
      prompt = this.extraPrompt(recordingPath ? recording : null);
      historyQuestion = "[Follow-up screenshot question]";
    } else {
      prompt = this.screenshotPrompt(recordingPath ? recording : null);
      historyQuestion = recordingPath ? "[Screenshot + audio question]" : "[Screenshot question]";
    }

    signal.throwIfAborted();
    const gemini = new GoogleGenerativeAI(apiKey).getGenerativeModel(this.buildModelConfig(model));
    const result = await gemini.generateContentStream([prompt, ...parts], { signal });
    // The SDK also reads a second branch of the stream. Handle its rejection on abort.
    void result.response.catch(() => {});
    signal.throwIfAborted();
    let response = "";
    let usage;
    for await (const chunk of result.stream) {
      signal.throwIfAborted();
      const text = this.extractVisibleText(chunk);
      if (text) {
        response += text;
        emitChunk(response);
      }
      if (chunk.usageMetadata) usage = chunk.usageMetadata;
    }
    signal.throwIfAborted();
    this.logUsage(kind, usage, model);
    if (!response.trim()) throw new Error("Gemini returned no answer. Please try again.");
    if (recordingPath && audio && audio.getLatestRecording() === recording) {
      audio.clearPendingAudio();
    }
    return { response, historyQuestion, recordingPath };
  }

  private textPrompt(trimmed: string, previousResponse: string | undefined, names: string[]) {
    const historyText = this.formatHistoryContext();
    const priorContext =
      historyText || (previousResponse || this.lastResponseText || "").slice(0, 12000);
    const activeRole = process.env.INTERVIEW_ROLE || "Full Stack";
    const activeLang = process.env.CODING_LANGUAGE || "Java";
    return [
      ENGLISH_ONLY,
      `You are a silent, real-time AI interview co-pilot helping a candidate (target role: **${activeRole}**, default coding language: **${activeLang}**).`,
      `Answer the follow-up question clearly, concisely, and naturally for a live interview.`,
      `When writing code/DSA solutions, ALWAYS use **${activeLang}** unless the question explicitly asks for another language.`,
      names.length > 0
        ? `\nReference files attached (use them if relevant): ${names.join(", ")}.`
        : "",
      priorContext ? `\n${priorContext}\n` : "",
      `## Follow-Up Question\n${trimmed}`,
      `\nRules:`,
      `- Start directly with the answer (no filler).`,
      `- Adapt strictly to the question type: do NOT force Java/coding templates on math, aptitude, MCQ, theory, behavioral, or general questions.`,
      `- For **math/aptitude/puzzles/MCQs:** give exact final answer first, formula/idea, clear step-by-step calculation, and a quick shortcut/sanity check.`,
      `- For **DSA/coding/optimization:** explain the exact bottleneck, step-by-step optimization, Java code (\`\`\`java), Time/Space Big-O, edge cases, and likely interviewer twists.`,
      `- For **any other topic (backend/frontend/SQL/CS/behavioral/general):** answer directly in the clearest concise format with short bullets.`,
    ].join("\n");
  }

  private audioPrompt(pendingRecording: AudioRecording) {
    const recordingModeText =
      pendingRecording.recordingMode === "mixed"
        ? "both system audio and microphone input"
        : pendingRecording.recordingMode === "microphone-only"
          ? "microphone input only"
          : "system audio only";

    return [
      ENGLISH_ONLY,
      `You are a helpful assistant. The user is sending you audio instructions directly.`,
      ``,
      `## Audio Instruction`,
      ``,
      `You have ${Math.round(
        (pendingRecording.duration || 0) / 1000,
      )} seconds of audio (${recordingModeText}). Listen carefully and do exactly what the user asks.`,
      ``,
      `**Important:**`,
      `1. Focus on understanding the audio request clearly.`,
      `2. If any part is unclear, ask for clarification or make your best inference.`,
      `3. Perform the task or provide the requested information.`,
      `4. Be concise and direct in your response.`,
      `5. If the request is about a concept, explain it clearly and completely.`,
      ``,
      `---`,
      `Use this structure for your response (Markdown):`,
      ``,
      `# Analysis`,
      `**What you heard:** Summarize the audio request in one or two lines.`,
      ``,
      `# Response`,
      `**For Questions/Concepts:** Provide a clear, complete explanation.`,
      `**For Tasks:** Provide step-by-step instructions or directly do what was asked.`,
      `**For Code:** Provide working code examples with explanations.`,
      ``,
      `# Key Takeaways`,
      `Summarize the main points or actionable items in bullet format.`,
      ``,
      `---`,
      `Remember: Be helpful, clear, and concise. Focus on understanding the audio and responding directly to what was asked.`,
      `CODE FORMATTING: Use ONLY \`\`\` WITH the language specifier for all code blocks.`,
    ].join("\n");
  }

  private screenshotPrompt(pendingRecording: AudioRecording | null) {
    const hasAudioInstructions = Boolean(pendingRecording);
    const promptLines = [ENGLISH_ONLY];

    if (hasAudioInstructions) {
      const recordingModeText =
        pendingRecording?.recordingMode === "mixed"
          ? "both system audio and microphone input"
          : pendingRecording?.recordingMode === "microphone-only"
            ? "microphone input only"
            : "system audio only";

      promptLines.push(
        `You are a helpful assistant. Look at the images and listen to the audio. Do what the user asks in a clear and simple way.`,
        ``,
        `## Audio Instructions`,
        ``,
        `You have ${Math.round(
          (pendingRecording?.duration || 0) / 1000,
        )} seconds of audio (${recordingModeText}). Focus on the latest instructions.`,
        ``,
        `**Important rules:**`,
        `1. Focus on the most recent audio first.`,
        `2. If some words are unclear, use the images to guess the meaning.`,
        `3. Try to complete the task, not just describe it.`,
        `4. Keep the answer short, direct, and easy to follow.`,
        `5. Use what you see in the images to make better choices.`,
        `6. If the request is about a concept or algorithm, explain it simply and completely.`,
        ``,
        `**When the request is about a concept or algorithm, include:**`,
        `- A short, clear definition`,
        `- How it works (the main idea)`,
        `- A few simple examples`,
        `- Real‑world uses`,
        `- Performance: time and space complexity`,
        `- Edge cases and trade‑offs`,
        `- Related ideas and patterns`,
        `- Best practices`,
        `- Common interview follow‑ups`,
        ``,
        `If audio has multiple requests, do the latest ones first. If pronunciation is unclear, use the visual context to interpret it.`,
        ``,
      );
    } else {
      promptLines.push(
        `You are a helpful assistant. Look at the images and give clear, useful help in simple words.`,
        ``,
        `## Visual Task`,
        ``,
        `No audio was provided. Use only what you see to help the user.`,
        ``,
        `**Approach:**`,
        `1. Understand what the image shows (code, UI, document, etc.).`,
        `2. Guess what the user likely needs right now.`,
        `3. Be proactive: suggest fixes, improvements, or explanations.`,
        `4. Give practical, step‑by‑step help over long descriptions.`,
        `5. If this is a learning topic, explain it simply and fully.`,
        ``,
        `**When the image is about a concept or algorithm, include:**`,
        `- A short, clear definition`,
        `- How it works (the main idea)`,
        `- A few simple examples`,
        `- Real‑world uses`,
        `- Performance: time and space complexity`,
        `- Edge cases and trade‑offs`,
        `- Related ideas and patterns`,
        `- Best practices`,
        `- Common interview follow‑ups`,
        ``,
      );
    }

    const activeRole = process.env.INTERVIEW_ROLE || "Full Stack";
    const activeLang = process.env.CODING_LANGUAGE || "Java";
    const activeLangTag =
      activeLang.toLowerCase() === "c++"
        ? "cpp"
        : activeLang.toLowerCase() === "c#"
          ? "csharp"
          : activeLang.toLowerCase();

    promptLines.push(
      `---`,
      `Target role: **${activeRole}** | Default coding language: **${activeLang}**.`,
      `Your response MUST use this same structure (Markdown):`,
      ``,
      `# Analysis`,
      hasAudioInstructions
        ? `**Context:** In one or two lines, say what you heard in the audio (if any part was unclear, say how you inferred it) and what you see in the images.`
        : `**Context:** In one or two lines, say what you see in the images and what is most helpful to do now.`,
      ``,
      `# Solution`,
      `**For Educational/Concept Questions:**`,
      `- **Core Idea:** Short, clear definition`,
      `- **How It Works:** Main steps or mechanism`,
      `- **Examples:** Simple, focused examples`,
      `- **Real‑World Use:** Where this is used`,
      `- **Performance & Trade‑offs:** Time/space complexity, limits, alternatives`,
      `- **Best Practices:** What to prefer and avoid`,
      `- **Interview Notes:** Common follow‑ups`,
      ``,
      `**For Implementation Tasks:**`,
      hasAudioInstructions
        ? `Follow the audio. If something was unclear, state your best guess and proceed. Give the direct fix or steps in plain language.`
        : `Give the direct fix or steps based on the images. Keep it short and actionable.`,
      ``,
      `**Explain like you would to a teammate:**`,
      `- Use simple words`,
      `- Call out edge cases and pitfalls`,
      `- Mention production concerns when relevant`,
      `- Link ideas to known patterns when useful`,
      ``,
      `# Response Format — ADAPT STRICTLY TO THE QUESTION TYPE`,
      `First identify what kind of question is shown/asked, and use **ONLY** the matching format below. Do NOT force coding/Java sections on non-coding questions.`,
      ``,
      `## Case A: Aptitude / Mathematics / Probability / Logical Puzzle / MCQ`,
      `- **Direct Answer:** exact final value or option (e.g., **Option C — 24**).`,
      `- **Formula / Trick:** exact formula, identity, or reasoning pattern.`,
      `- **Step-by-Step Solution:** clean, numbered arithmetic/logic steps.`,
      `- **Shortcut / Sanity Check:** fast mental-math shortcut or check confirming the answer.`,
      ``,
      `## Case B: DSA / Coding Problem (Use ${activeLang} by default)`,
      `### 1. Clarify & Assumptions`,
      `- 1-2 quick edge cases / constraints to confirm aloud first (empty input, duplicates, negatives, sorted?, size of n, overflow).`,
      ``,
      `### 2. Brute Force`,
      `- 1-2 lines explaining the naive approach + clean runnable **${activeLang}** code block (\`\`\`${activeLangTag}).`,
      `- **Complexity:** \`Time: O(...) | Space: O(...)\``,
      ``,
      `### 3. Why Brute Force Is Slow (Exact Bottleneck)`,
      `- Pinpoint the exact repeated work or wasted scan in 1-2 lines.`,
      ``,
      `### 4. How We Optimize (Step-by-Step)`,
      `- Show the exact transition: Brute Force -> Better (if any) -> Optimal.`,
      `- Name the pattern / data structure (HashMap, Two Pointers, Sliding Window, Prefix Sum, Binary Search, Monotonic Stack, Heap, Greedy, DP, etc.).`,
      `- Explain **exactly why** this eliminates the bottleneck and what invariant holds.`,
      ``,
      `### 5. Optimal Solution`,
      `- Clean, bug-free, readable **${activeLang}** code block (\`\`\`${activeLangTag}) using standard library helpers (unless the question explicitly requires another language).`,
      `- **Complexity:** \`Time: O(...) | Space: O(...)\` with a 1-2 line proof.`,
      ``,
      `### 6. Dry Run & Edge Cases`,
      `- Compact step-by-step trace on a small input (show key variables/state -> output).`,
      `- 2-3 critical edge cases (empty, single element, duplicates, boundary/overflow).`,
      ``,
      `### 7. Likely Interviewer Follow-Ups`,
      `- 2-3 sharp twists the interviewer can ask (e.g., O(1) extra space, streaming/huge input, immutability, variant problem) with 1-line answers each.`,
      ``,
      `## Case C: Theory / Tech (Frontend, Backend, SQL, OS, DBMS, CN, System Design, Debugging)`,
      `- **Direct Answer (1-2 lines):** crisp headline answer.`,
      `- **How It Works / Key Points:** 3-5 short bullets (exact mechanism, or root cause + fix if debugging).`,
      `- **Trade-offs / Pitfalls:** 1-2 practical bullets.`,
      `- **Snippet (only if useful):** minimal snippet.`,
      ``,
      `## Case D: CV / Resume / Behavioral / General / Completely Different Question`,
      `- **If asking from the candidate's CV/resume** (intro, project walkthrough, internship/experience, tech choices, listed skills): speak in first person (**"I"/"my"**), NEVER say "according to the CV", use ONLY exact facts/projects/stack/metrics from the attached CV (never invent numbers — mark missing metrics as \`[your exact metric]\`), and cover: **Overview & Problem -> My Role -> Tech Stack & Why -> Architecture/Flow -> Challenge & Fix -> Result -> Improvements -> 2-3 Likely Follow-Ups**.`,
      `- **Otherwise:** Answer directly and naturally in the best format for that specific question (for behavioral use full **STAR** steps). No forced coding templates.`,
      ``,
      `---`,
      hasAudioInstructions
        ? `Reminder: Prefer recent audio, no filler intro, start immediately with the answer.`
        : `Reminder: No filler intro, start immediately with the answer.`,
      `CODE FORMATTING: When showing code, use ONLY \`\`\` WITH the language specifier (default \`\`\`java).`,
    );
    return promptLines.join("\n");
  }

  private extraPrompt(pendingRecording: AudioRecording | null) {
    const hasAudioInstructions = Boolean(pendingRecording);
    const promptLines = [ENGLISH_ONLY];

    if (hasAudioInstructions) {
      const recordingModeText =
        pendingRecording?.recordingMode === "mixed"
          ? "both system audio and microphone input"
          : pendingRecording?.recordingMode === "microphone-only"
            ? "microphone input only"
            : "system audio only";

      promptLines.push(
        `You are a helpful assistant. This is a follow‑up. Use the new images and the audio to give a clear, simple answer.`,
        ``,
        `## Follow‑up Audio`,
        ``,
        `You have ${Math.round(
          (pendingRecording?.duration || 0) / 1000,
        )} seconds of audio (${recordingModeText}). Focus on the latest instructions and build on what came before.`,
        ``,
        `**Important rules:**`,
        `1. Focus on the most recent audio first.`,
        `2. If something is unclear, use the images and prior context to infer it.`,
        `3. Do the task; avoid long descriptions.`,
        `4. Keep it short, direct, and easy to follow.`,
        `5. Show how this continues or improves the previous result.`,
        `6. If the topic is a concept or algorithm, explain it simply and completely.`,
        ``,
        `**When the follow‑up is about a concept or algorithm, include:**`,
        `- A short, clear definition`,
        `- How it works (main idea)`,
        `- Simple examples`,
        `- Real‑world uses`,
        `- Performance: time and space complexity`,
        `- Edge cases and trade‑offs`,
        `- Related ideas and patterns`,
        `- Best practices`,
        `- Common interview follow‑ups`,
        ``,
        `If multiple requests are in the audio, handle the newest ones first.`,
        ``,
      );
    } else {
      promptLines.push(
        `You are a helpful assistant. This is a follow‑up. Use the new images to add helpful, simple guidance.`,
        ``,
        `## Follow‑up Visual Task`,
        ``,
        `No audio was provided. Build on the previous step and add more value based on what you see.`,
        ``,
        `**Approach:**`,
        `1. Continue from the last result and improve it.`,
        `2. Suggest the next best steps or fixes.`,
        `3. Keep help practical and step‑by‑step.`,
        `4. If this is a learning topic, explain it simply and fully.`,
        ``,
        `**When the follow‑up is about a concept or algorithm, include:**`,
        `- A short, clear definition`,
        `- How it works (main idea)`,
        `- Simple examples`,
        `- Real‑world uses`,
        `- Performance: time and space complexity`,
        `- Edge cases and trade‑offs`,
        `- Related ideas and patterns`,
        `- Best practices`,
        `- Common interview follow‑ups`,
        ``,
      );
    }

    promptLines.push(
      `---`,
      `Use this same structure for the follow‑up (Markdown):`,
      ``,
      `# Follow‑up Analysis`,
      hasAudioInstructions
        ? `**Context:** In one or two lines, say what changed based on the new audio and images, and how it continues from before.`
        : `**Context:** In one or two lines, say what changed in the new images, and how you will build on the previous step.`,
      ``,
      `# Advanced Solution`,
      `**For Educational/Concept Follow‑ups:**`,
      `- **Build on Context:** Expand the earlier explanation`,
      `- **Details:** Add the next level of detail`,
      `- **Examples:** Show clearer or stronger examples`,
      `- **Real‑World:** Note practical uses`,
      `- **Performance:** Time/space complexity, limits, alternatives`,
      `- **Best Practices:** What to prefer and avoid`,
      `- **Interview Notes:** Useful follow‑ups`,
      ``,
      `**For Implementation Follow‑ups:**`,
      hasAudioInstructions
        ? `Do the follow‑up steps from the audio. If something is unclear, state your assumption and proceed.`
        : `Do the follow‑up steps from the images. Keep it short and practical.`,
      ``,
      `**Show progress:**`,
      `- Mention edge cases and pitfalls`,
      `- Note scalability/maintainability when relevant`,
      `- Mention tests or debugging steps if useful`,
      `- Refer to known patterns when helpful`,
      ``,
      `# Enhanced Implementation`,
      `Provide TWO code blocks:`,
      `- **Brute Force Version:** The earlier or naive approach (clearly labeled)`,
      `- **Optimized Version:** The improved follow‑up approach (clearly labeled)`,
      `- Use \`\`\`language\ncode\n\`\`\` for each block`,
      ``,
      `## Change Log (Brute ➝ Optimized)`,
      `- **What Changed:** List the key differences`,
      `- **Why It Changed:** Explain the reason (performance, memory, clarity)`,
      `- **Impact:** Note time/space complexity improvement and trade‑offs`,
      ``,
      `# Progressive Insights`,
      hasAudioInstructions
        ? `**If Educational:** List the main new ideas, including performance and edge cases. **If Implementation:** Summarize the follow‑up change and benefit.`
        : `**If Educational:** List the main new ideas, including performance and edge cases. **If Implementation:** Summarize the follow‑up change and benefit.`,
      ``,
      `---`,
      hasAudioInstructions
        ? `Reminder: Prefer recent audio, be clear about assumptions, keep it concise.`
        : `Reminder: Be proactive, helpful, and concise.`,
      `CODE FORMATTING: Use ONLY \`\`\` WITH the language specifier for all code blocks.`,
    );
    return promptLines.join("\n");
  }

  public resetProcessing(): void {
    this.activeRequest?.abort();
    this.activeSummary?.abort();
    this.activeRequest = null;
    this.activeSummary = null;
    this.lastResponseText = "";
    this.conversationSummary = "";
    this.conversationHistory = [];
    this.deps.getAudioHelper()?.clearPendingAudio();
    this.deps.setHasFollowedUp(false);
    this.deps.clearQueues();
    this.deps.setView("initial");

    const mainWindow = this.deps.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send("reset-view");
    }
  }

  public isProcessing(): boolean {
    return this.activeRequest !== null;
  }
}
