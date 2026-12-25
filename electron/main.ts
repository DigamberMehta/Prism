import { listeningModel, nativeModels, TRANSCRIBE } from "./StreamingSession";
import { BrowserWindow, app, screen } from "electron";

import { AudioHelper } from "./AudioHelper";
import { FileReferenceHelper } from "./FileReferenceHelper";
import { NotesHelper } from "./NotesHelper";
import {
  DIRECT_AUDIO_MODE_ID,
  GeminiLiveHelper,
  LiveStatus,
  UsageEvent,
  VadMode,
} from "./GeminiLiveHelper";
import { ProcessingHelper } from "./ProcessingHelper";
import { ScreenCaptureHelper } from "./ScreenCaptureHelper";
import { ScreenshotHelper } from "./ScreenshotHelper";
import { ShortcutsHelper } from "./shortcuts";
import { PinManager } from "./PinHelper";
import { initializeIpcHandlers } from "./ipcHandlers";
import path from "path";
import fs from "fs";

let store: any = null;

export interface AppLogEntry {
  id: number;
  timestamp: string;
  level: "info" | "warn" | "error" | "api";
  source: string;
  message: string;
}

export interface UsageBucket {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedUsd: number;
  estimatedInr: number;
  requests: number;
}

export interface UsageStats {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedUsd: number;
  estimatedInr: number;
  requests: number;
  liveTurns: number;
  apiCalls: number;
  directAudio: UsageBucket;
}

const emptyBucket = (): UsageBucket => ({
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  estimatedUsd: 0,
  estimatedInr: 0,
  requests: 0,
});

const USD_TO_INR = 86;
const sessionUsage: UsageStats = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  estimatedUsd: 0,
  estimatedInr: 0,
  requests: 0,
  liveTurns: 0,
  apiCalls: 0,
  directAudio: emptyBucket(),
};

function estimateCostUsd(event: UsageEvent): number {
  const u = event.usage || {};
  const promptTok = Number(u.promptTokenCount ?? 0) || 0;
  const outputTok =
    (Number(u.responseTokenCount ?? u.candidatesTokenCount ?? 0) || 0) +
    (Number(u.thoughtsTokenCount ?? 0) || 0);

  // Standard generateContent API approximate rates (conservative tier estimates)
  const m = (event.model || "").toLowerCase();
  if (event.source === "direct-audio") {
    const details = Array.isArray(u.promptTokensDetails)
      ? u.promptTokensDetails
      : null;
    let inCost = 0;
    if (details && details.length > 0) {
      let remaining = promptTok;
      for (const item of details) {
        const count = Number(item.tokenCount) || 0;
        const rate = item.modality === "AUDIO" ? 1.0 : 0.5;
        inCost += count * rate;
        remaining -= count;
      }
      inCost += Math.max(0, remaining) * 0.5;
    } else {
      inCost = promptTok * 1.0;
    }
    return (inCost + outputTok * 3.0) / 1_000_000;
  }
  if (m === TRANSCRIBE) return (promptTok * 2.5 + outputTok * 15) / 1_000_000;
  if (nativeModels.has(m)) {
    const subtotal = (details: any[], total: number, output: boolean) => {
      let cost = 0;
      let remaining = total;
      for (const item of details || []) {
        const count = Number(item.tokenCount) || 0;
        const rate = item.modality === "AUDIO" ? (output ? 12 : 3)
          : output ? 4.5 : item.modality === "TEXT" ? 0.75 : 1;
        cost += count * rate;
        remaining -= count;
      }
      return cost + Math.max(0, remaining) * (output ? 12 : 3);
    };
    return (subtotal(u.promptTokensDetails, promptTok, false) +
      subtotal(u.responseTokensDetails, outputTok, true)) / 1_000_000;
  }
  let inRate = 0.5;
  let outRate = 2.0;
  if (m === "gemini-3.5-flash-lite") {
    inRate = 0.30;
    outRate = 2.50;
  } else if (m.includes("lite") || m.includes("helium")) {
    inRate = 0.25;
    outRate = 1.5;
  } else if (m.includes("carbon") || m.includes("pro")) {
    inRate = 2.0;
    outRate = 10.0;
  } else if (m.includes("neon")) {
    inRate = 1.0;
    outRate = 5.0;
  }
  return (promptTok / 1_000_000) * inRate + (outputTok / 1_000_000) * outRate;
}

export function getUsageStats(): UsageStats {
  return {
    ...sessionUsage,
    directAudio: { ...sessionUsage.directAudio },
  };
}

export function resetUsageStats(): UsageStats {
  sessionUsage.inputTokens = 0;
  sessionUsage.outputTokens = 0;
  sessionUsage.totalTokens = 0;
  sessionUsage.estimatedUsd = 0;
  sessionUsage.estimatedInr = 0;
  sessionUsage.requests = 0;
  sessionUsage.liveTurns = 0;
  sessionUsage.apiCalls = 0;
  sessionUsage.directAudio = emptyBucket();
  const snap = getUsageStats();
  if (state?.mainWindow && !state.mainWindow.isDestroyed()) {
    try {
      state.mainWindow.webContents.send("usage-updated", snap);
    } catch {
      // ignore
    }
  }
  return snap;
}

export function recordUsage(event: UsageEvent): void {
  const u = event.usage;
  if (!u) return;
  const inTok = Number(u.promptTokenCount ?? 0) || 0;
  const outTok =
    (Number(u.responseTokenCount ?? u.candidatesTokenCount ?? 0) || 0) +
    (Number(u.thoughtsTokenCount ?? 0) || 0);
  const totalTok = Number(u.totalTokenCount ?? inTok + outTok) || inTok + outTok;
  const costUsd = estimateCostUsd(event);

  sessionUsage.inputTokens += inTok;
  sessionUsage.outputTokens += outTok;
  sessionUsage.totalTokens += totalTok;
  sessionUsage.estimatedUsd += costUsd;
  sessionUsage.estimatedInr = sessionUsage.estimatedUsd * USD_TO_INR;
  sessionUsage.requests += 1;
  if (event.source === "direct-audio") {
    sessionUsage.directAudio.inputTokens += inTok;
    sessionUsage.directAudio.outputTokens += outTok;
    sessionUsage.directAudio.totalTokens += totalTok;
    sessionUsage.directAudio.estimatedUsd += costUsd;
    sessionUsage.directAudio.estimatedInr =
      sessionUsage.directAudio.estimatedUsd * USD_TO_INR;
    sessionUsage.directAudio.requests += 1;
  } else if (event.source === "live") {
    sessionUsage.liveTurns += 1;
  } else {
    sessionUsage.apiCalls += 1;
  }

  const snap = getUsageStats();
  if (state?.mainWindow && !state.mainWindow.isDestroyed()) {
    try {
      state.mainWindow.webContents.send("usage-updated", snap);
    } catch {
      // ignore
    }
  }
}

export interface HitRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const hitState: {
  toolbar: HitRect | null;
  panel: HitRect | null;
  menuPinned: boolean;
  dragActive: boolean;
  lastIgnore: boolean | null;
  pollTimer: NodeJS.Timeout | null;
} = {
  toolbar: null,
  panel: null,
  menuPinned: false,
  dragActive: false,
  lastIgnore: null,
  pollTimer: null,
};

function pointInRect(lx: number, ly: number, r: HitRect | null): boolean {
  if (!r || r.width <= 0 || r.height <= 0) return false;
  const pad = 4;
  return (
    lx >= r.x - pad &&
    lx <= r.x + r.width + pad &&
    ly >= r.y - pad &&
    ly <= r.y + r.height + pad
  );
}

function syncMouseIgnoreState(): void {
  const win = state?.mainWindow;
  if (!win || win.isDestroyed() || !state.isWindowVisible) return;

  // If no rects reported yet, fall back to renderer-driven behavior
  if (!hitState.toolbar && !hitState.panel && !hitState.menuPinned && !hitState.dragActive) {
    return;
  }

  let shouldIgnore = true;
  if (hitState.dragActive || hitState.menuPinned) {
    shouldIgnore = false;
  } else {
    try {
      const cursor = screen.getCursorScreenPoint();
      const bounds = win.getBounds();
      const lx = cursor.x - bounds.x;
      const ly = cursor.y - bounds.y;
      if (pointInRect(lx, ly, hitState.toolbar) || pointInRect(lx, ly, hitState.panel)) {
        shouldIgnore = false;
      }
    } catch {
      return;
    }
  }

  if (hitState.lastIgnore !== shouldIgnore) {
    hitState.lastIgnore = shouldIgnore;
    try {
      if (shouldIgnore) {
        win.setIgnoreMouseEvents(true, { forward: true });
      } else {
        win.setIgnoreMouseEvents(false);
      }
    } catch {
      // ignore
    }
  }
}

export function updateHitRegion(
  kind: "toolbar" | "panel",
  rect: HitRect | null,
): void {
  hitState[kind] = rect;
  syncMouseIgnoreState();
}

export function setMenuPinned(pinned: boolean): void {
  hitState.menuPinned = pinned;
  syncMouseIgnoreState();
}

export function setDragActive(active: boolean): void {
  hitState.dragActive = active;
  syncMouseIgnoreState();
}

export function notifyIgnoreState(ignored: boolean): void {
  hitState.lastIgnore = ignored;
}

const MAX_APP_LOGS = 250;
let appLogSeq = 1;
const appLogBuffer: AppLogEntry[] = [];

// Logging function
const LOG_FILE = path.join(process.env.HOME || "/tmp", "Library/Logs/Cass.log");

function ensureLogDir() {
  const logDir = path.dirname(LOG_FILE);
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }
}

function classifyLog(raw: string): {
  level: AppLogEntry["level"];
  source: string;
} {
  const lower = raw.toLowerCase();
  let source = "App";
  if (
    raw.includes("[GeminiLive]") ||
    raw.includes("[DirectAudio]") ||
    raw.includes("[Timing]")
  ) {
    source = "Live API";
  }
  else if (raw.includes("[AudioMixer]") || raw.includes("[SystemTap]") || raw.includes("[Mic]")) source = "Audio";
  else if (raw.includes("[API]") || raw.includes("ProcessingHelper") || raw.includes("Gemini")) source = "API";
  else if (raw.includes("[Screenshot]")) source = "Screen";
  else if (raw.includes("[LiveIn]")) source = "LiveIn";
  else if (raw.includes("[RENDERER]")) source = "UI";

  let level: AppLogEntry["level"] = "info";
  if (
    raw.includes("[ERROR]") ||
    lower.includes("error:") ||
    lower.includes("failed") ||
    lower.includes("refusing") ||
    lower.includes("api key not found") ||
    lower.includes("enoent") ||
    lower.includes("timed out")
  ) {
    level = "error";
  } else if (
    raw.includes("WARNING") ||
    raw.includes("WARN") ||
    lower.includes("warn") ||
    lower.includes("goaway") ||
    lower.includes("reconnecting") ||
    lower.includes("rejected") ||
    lower.includes("closed (code=")
  ) {
    level = "warn";
  } else if (
    source === "Live API" ||
    source === "API" ||
    raw.includes("Snapshot sent") ||
    raw.includes("Watch frame sent") ||
    raw.includes("Setup complete") ||
    raw.includes("Config updated")
  ) {
    level = "api";
  }
  return { level, source };
}

function recordAppLog(message: string, forcedLevel?: AppLogEntry["level"]) {
  // Skip ultra-noisy renderer mic polling lines from the structured in-app tab
  if (message.includes("[MicDebug] checkRecordingStatus") || message.includes("[MicDebug] Making API call") || message.includes("[MicDebug] API response received")) {
    return;
  }
  const { level, source } = classifyLog(message);
  const entry: AppLogEntry = {
    id: appLogSeq++,
    timestamp: new Date().toISOString(),
    level: forcedLevel ?? level,
    source,
    message,
  };
  appLogBuffer.push(entry);
  if (appLogBuffer.length > MAX_APP_LOGS) {
    appLogBuffer.shift();
  }
  if (state?.mainWindow && !state.mainWindow.isDestroyed()) {
    try {
      state.mainWindow.webContents.send("app-log-entry", entry);
    } catch {
      // ignore if window is tearing down
    }
  }
}

export function getAppLogs(): AppLogEntry[] {
  return [...appLogBuffer];
}

export function clearAppLogs(): void {
  appLogBuffer.length = 0;
}

function logToFile(message: string, level?: AppLogEntry["level"]) {
  ensureLogDir();
  const timestamp = new Date().toISOString();
  const logMessage = `[${timestamp}] ${message}\n`;
  try {
    fs.appendFileSync(LOG_FILE, logMessage, "utf-8");
  } catch {
    // ignore file write errors
  }
  recordAppLog(message, level);
  console.log(message);
}

async function initializeStore() {
  try {
    const fs = await import("fs/promises");
    const userDataPath =
      process.env.APPDATA ||
      (process.platform === "darwin"
        ? path.join(process.env.HOME || "", "Library", "Application Support")
        : path.join(process.env.HOME || "", ".config"));

    const configPath = path.join(userDataPath, "cass", "config.json");

    store = {
      _configPath: configPath,
      get: async (key: string) => {
        try {
          await fs.access(configPath);
        } catch (error) {
          await fs.mkdir(path.dirname(configPath), { recursive: true });
          await fs.writeFile(configPath, JSON.stringify({}), "utf8");
          return undefined;
        }
        try {
          const data = await fs.readFile(configPath, "utf8");
          const config = JSON.parse(data || "{}");
          return config[key];
        } catch (readError) {
          console.error(
            `Error reading config file at ${configPath}:`,
            readError,
          );
          try {
            await fs.writeFile(configPath, JSON.stringify({}), "utf8");
          } catch (writeError) {
            console.error(
              `Failed to reset corrupted config file at ${configPath}:`,
              writeError,
            );
          }
          return undefined;
        }
      },
      set: async (key: string, value: any) => {
        try {
          await fs.mkdir(path.dirname(configPath), { recursive: true });
          let config = {};
          try {
            const data = await fs.readFile(configPath, "utf8");
            config = JSON.parse(data || "{}");
          } catch (error) {
            // Ignore if file doesn't exist
          }
          config = { ...config, [key]: value };
          await fs.writeFile(
            configPath,
            JSON.stringify(config, null, 2),
            "utf8",
          );
          return true;
        } catch (error) {
          console.error(`Error setting ${key} in config:`, error);
          return false;
        }
      },
    };
    return true;
  } catch (error) {
    console.error("Error initializing config store:", error);
    store = null;
    return false;
  }
}

export async function getStoreValue(key: string): Promise<any> {
  if (!store) {
    const initialized = await initializeStore();
    if (!initialized || !store) {
      console.error("Store access failed: Could not initialize store.");
      return undefined;
    }
  }
  return store.get(key);
}

export async function setStoreValue(key: string, value: any): Promise<boolean> {
  if (!store) {
    const initialized = await initializeStore();
    if (!initialized || !store) {
      console.error("Store access failed: Could not initialize store.");
      return false;
    }
  }
  return store.set(key, value);
}

interface ProcessingEvents {
  FOLLOW_UP_SUCCESS: string;
  FOLLOW_UP_ERROR: string;
  FOLLOW_UP_CHUNK: string;
  API_KEY_INVALID: string;
  INITIAL_START: string;
  RESPONSE_SUCCESS: string;
  INITIAL_RESPONSE_ERROR: string;
  FOLLOW_UP_START: string;
  RESPONSE_CHUNK: string;
  RESET: string;
}

interface State {
  mainWindow: BrowserWindow | null;
  isWindowVisible: boolean;
  windowPosition: { x: number; y: number } | null;
  windowSize: { width: number; height: number } | null;
  windowOpacity: number;
  screenWidth: number;
  screenHeight: number;
  currentX: number;
  currentY: number;
  shortcutsHelper: any;
  hasFollowedUp: boolean;
  PROCESSING_EVENTS: ProcessingEvents;
  screenshotHelper: any;
  processingHelper: any;
  screenCaptureHelper: ScreenCaptureHelper | null;
  audioHelper: AudioHelper | null;
  geminiLiveHelper: GeminiLiveHelper | null;
  fileReferenceHelper: FileReferenceHelper | null;
  notesHelper: NotesHelper | null;
  view: "initial" | "response" | "followup";
  step: number;
}

const state: State = {
  mainWindow: null,
  isWindowVisible: false,
  windowPosition: null,
  windowSize: null,
  windowOpacity: 1.0,
  screenWidth: 0,
  screenHeight: 0,
  currentX: 0,
  currentY: 0,
  shortcutsHelper: null,
  hasFollowedUp: false,
  screenshotHelper: null,
  processingHelper: null,
  screenCaptureHelper: null,
  audioHelper: null,
  geminiLiveHelper: null,
  fileReferenceHelper: null,
  notesHelper: null,
  view: "initial",
  step: 0,
  PROCESSING_EVENTS: {
    API_KEY_INVALID: "processing-api-key-invalid",
    INITIAL_START: "initial-start",
    RESPONSE_SUCCESS: "response-success",
    INITIAL_RESPONSE_ERROR: "response-error",
    FOLLOW_UP_START: "follow-up-start",
    FOLLOW_UP_SUCCESS: "follow-up-success",
    FOLLOW_UP_ERROR: "follow-up-error",
    FOLLOW_UP_CHUNK: "follow-up-chunk",
    RESPONSE_CHUNK: "response-chunk",
    RESET: "reset",
  },
};

export interface IProcessingHelperDeps {
  getScreenshotHelper: () => ScreenshotHelper;
  getMainWindow: () => BrowserWindow | null;
  getView: () => "initial" | "response" | "followup";
  setView: (view: "initial" | "response" | "followup") => void;
  getConfiguredModel: () => Promise<string>;
  setHasFollowedUp: (hasFollowedUp: boolean) => void;
  clearQueues: () => void;
  PROCESSING_EVENTS: typeof state.PROCESSING_EVENTS;
  getAudioHelper: () => AudioHelper | null;
  getRecordingStatus: () => { isRecording: boolean; recording?: any };
  getFileReferenceHelper?: () => FileReferenceHelper | null;
}

export interface IShortcutsHelperDeps {
  getMainWindow: () => BrowserWindow | null;
  takeScreenshot: () => Promise<string>;
  getImagePreview: (filepath: string) => Promise<string>;
  processingHelper: ProcessingHelper | null;
  clearQueues: () => void;
  setView: (view: "initial" | "response" | "followup") => void;
  isWindowUsable: () => boolean;
  toggleMainWindow: () => void;
  moveWindowLeft: () => void;
  moveWindowRight: () => void;
  moveWindowUp: () => void;
  moveWindowDown: () => void;
  quitApplication: () => void;
  PROCESSING_EVENTS: typeof state.PROCESSING_EVENTS;
  setHasFollowedUp: (value: boolean) => void;
  getHasFollowedUp: () => boolean;
  getConfiguredModel: () => Promise<string>;
  stopRecording: () => Promise<{ success: boolean; error?: string }>;
  getAudioHelper: () => AudioHelper | null;
  getGeminiLiveHelper: () => GeminiLiveHelper | null;
  adjustWindowOpacity: (delta: number) => number;
}

export interface initializeIpcHandlerDeps {
  getConfiguredModel: () => Promise<string>;
  getMainWindow: () => BrowserWindow | null;
  getScreenshotQueue: () => string[];
  getExtraScreenshotQueue: () => string[];
  processingHelper?: ProcessingHelper;
  setWindowDimensions: (width: number, height: number) => void;
  takeScreenshot: () => Promise<string>;
  toggleMainWindow: () => void;
  clearQueues: () => void;
  setView: (view: "initial" | "response" | "followup") => void;
  moveWindowLeft: () => void;
  moveWindowRight: () => void;
  moveWindowUp: () => void;
  moveWindowDown: () => void;
  quitApplication: () => void;
  getView: () => "initial" | "response" | "followup";
  createWindow: () => Promise<BrowserWindow>;
  PROCESSING_EVENTS: typeof state.PROCESSING_EVENTS;
  setHasFollowedUp: (value: boolean) => void;
  getAudioHelper: () => AudioHelper | null;
  getRecordingStatus: () => { isRecording: boolean; recording?: any };
  startRecording: () => Promise<{ success: boolean; error?: string }>;
  stopRecording: () => Promise<{
    success: boolean;
    recording?: any;
    error?: string;
  }>;
  getAudioBase64: (filePath: string) => Promise<string>;
  getGeminiLiveHelper: () => GeminiLiveHelper | null;
  getWindowOpacity: () => number;
  setWindowOpacity: (value: number) => number;
  adjustWindowOpacity: (delta: number) => number;
  getFileReferenceHelper: () => FileReferenceHelper | null;
  getNotesHelper: () => NotesHelper | null;
  getShortcutsHelper: () => ShortcutsHelper | null;
  getPinManager: () => PinManager;
}

function initializeHelpers() {
  state.screenshotHelper = new ScreenshotHelper(state.view);
  state.screenCaptureHelper = new ScreenCaptureHelper();
  state.audioHelper = new AudioHelper();
  state.fileReferenceHelper = new FileReferenceHelper((msg, level) =>
    logToFile(msg, level),
  );
  state.notesHelper = new NotesHelper((msg, level) => logToFile(msg, level));
  state.geminiLiveHelper = new GeminiLiveHelper({
    getApiKey: async () => (await getStoreValue("api-key")) || process.env.API_KEY,
    getLiveModel: async () => {
      const saved = await getStoreValue("listening-model");
      if (saved === DIRECT_AUDIO_MODE_ID) return DIRECT_AUDIO_MODE_ID;
      return listeningModel(saved, await getStoreValue("live-model"));
    },
    getAnswerModel: getConfiguredModel,
    getThinkingLevel: async () =>
      (await getStoreValue("thinking-level")) || "medium",
    getLiveAudioMode: async () =>
      ((await getStoreValue("live-audio-mode")) as "system" | "mixed") || "system",
    getInterviewRole: async () =>
      (await getStoreValue("interview-role")) || "Full Stack",
    getCodingLanguage: async () =>
      (await getStoreValue("coding-language")) || "Java",
    getVadMode: async () =>
      ((await getStoreValue("vad-mode")) as VadMode) || "calm",
    getSilenceThreshold: async () => {
      const val = Number((await getStoreValue("direct-silence-threshold")) ?? 0.008);
      return Number.isFinite(val) ? val : 0.008;
    },
    getMaxOutputTokens: async () => {
      const val = Number((await getStoreValue("max-output-tokens")) ?? 1500);
      return Number.isFinite(val) && val > 0 ? val : 1500;
    },
    getPinnedDocuments: async () => {
      const helper = state.fileReferenceHelper;
      if (!helper) return [];
      return await helper.getPinnedDocsForLive();
    },
    getScreenshotHelper: () => state.screenshotHelper,
    onStatusChange: (status: LiveStatus) => {
      const win = state.mainWindow;
      if (win && !win.isDestroyed()) {
        win.webContents.send("live-status-changed", status);
      }
    },
    onTurnStart: () => {
      const win = state.mainWindow;
      setView("response");
      if (win && !win.isDestroyed()) {
        win.webContents.send(state.PROCESSING_EVENTS.INITIAL_START);
      }
    },
    onTextChunk: (text: string) => {
      const win = state.mainWindow;
      if (win && !win.isDestroyed()) {
        win.webContents.send(state.PROCESSING_EVENTS.RESPONSE_CHUNK, {
          response: text,
        });
      }
    },
    onTurnComplete: (fullText: string) => {
      const win = state.mainWindow;
      if (win && !win.isDestroyed()) {
        win.webContents.send(state.PROCESSING_EVENTS.RESPONSE_SUCCESS, {
          response: fullText,
        });
      }
    },
    onError: (message: string) => {
      logToFile(`[GeminiLive] [ERROR] ${message}`, "error");
      const win = state.mainWindow;
      if (win && !win.isDestroyed()) {
        win.webContents.send(
          state.PROCESSING_EVENTS.INITIAL_RESPONSE_ERROR,
          message,
        );
      }
    },
    onInputTranscript: (text: string) => {
      logToFile(`[LiveIn] ${text}`);
      const win = state.mainWindow;
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.send("live-input-transcript", {
            text,
            timestamp: Date.now(),
          });
        } catch {
          // ignore
        }
      }
    },
    onUsage: (event: UsageEvent) => {
      recordUsage(event);
    },
    log: (message: string) => {
      logToFile(message);
    },
  });
  state.processingHelper = new ProcessingHelper({
    getScreenshotHelper,
    getMainWindow,
    getView,
    setView,
    getScreenshotQueue,
    getExtraScreenshotQueue,
    clearQueues,
    takeScreenshot,
    setHasFollowedUp,
    getHasFollowedUp,
    PROCESSING_EVENTS: state.PROCESSING_EVENTS,
    getConfiguredModel,
    getAudioHelper,
    getRecordingStatus,
    getFileReferenceHelper,
  } as IProcessingHelperDeps);
  state.shortcutsHelper = new ShortcutsHelper({
    getMainWindow,
    takeScreenshot,
    processingHelper: state.processingHelper,
    clearQueues,
    setView,
    isWindowUsable,
    toggleMainWindow,
    moveWindowLeft: () =>
      moveWindowHorizontal((x) =>
        Math.max(-(state.windowSize?.width || 0) / 2, x - state.step),
      ),
    moveWindowRight: () =>
      moveWindowHorizontal((x) =>
        Math.min(
          state.screenWidth - (state.windowSize?.width || 0) / 2,
          x + state.step,
        ),
      ),
    moveWindowUp: () => moveWindowVertical((y) => y - state.step),
    moveWindowDown: () => moveWindowVertical((y) => y + state.step),
    quitApplication,
    PROCESSING_EVENTS: state.PROCESSING_EVENTS,
    setHasFollowedUp,
    getHasFollowedUp,
    getConfiguredModel,
    stopRecording,
    getAudioHelper,
    getGeminiLiveHelper,
    adjustWindowOpacity,
  } as IShortcutsHelperDeps);
}

async function createWindow(): Promise<BrowserWindow> {
  logToFile("createWindow() called");
  if (state.mainWindow) {
    logToFile("Main window already exists");
    return state.mainWindow;
  }

  const primaryDisplay = screen.getPrimaryDisplay();
  const workAreaBounds = primaryDisplay.workArea;
  const initialWidth = 600;
  state.screenWidth = workAreaBounds.width;
  state.screenHeight = workAreaBounds.height;
  state.step = 60;
  state.currentX = Math.round(
    workAreaBounds.x + (workAreaBounds.width - initialWidth) / 2,
  );
  state.currentY = workAreaBounds.y + 8;

  const windowSettings: Electron.BrowserWindowConstructorOptions = {
    height: 600,
    width: initialWidth,
    x: state.currentX,
    y: state.currentY,
    alwaysOnTop: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: true,
      preload: path.join(__dirname, "preload.js"),
      scrollBounce: true,
    },
    show: false,
    frame: false,
    transparent: true,
    fullscreenable: false,
    hasShadow: false,
    backgroundColor: "#00000000",
    focusable: true,
    skipTaskbar: true,
    type: "panel", // Panel type has higher priority
    paintWhenInitiallyHidden: true,
    titleBarStyle: "hidden",
    enableLargerThanScreen: true,
    movable: true,
  };

  state.mainWindow = new BrowserWindow(windowSettings);
  logToFile("BrowserWindow created");

  // Ensure window starts non-interactive (click-through) immediately
  state.mainWindow.setIgnoreMouseEvents(true, { forward: true });

  // Add more detailed logging for window events
  state.mainWindow.webContents.on("did-finish-load", () => {
    console.log("Window finished loading");
    // Show the window after content loads
    if (!state.isWindowVisible) {
      state.mainWindow?.setOpacity(state.windowOpacity);
      state.mainWindow?.show();
      state.isWindowVisible = true;
    }
    // Re-enable click-through after load
    state.mainWindow?.setIgnoreMouseEvents(true, { forward: true });
  });

  state.mainWindow.webContents.on("did-start-loading", () => {
    // Ensure click-through during loading
    state.mainWindow?.setIgnoreMouseEvents(true, { forward: true });
  });

  state.mainWindow.on("show", () => {
    // Ensure click-through when window is shown
    state.mainWindow?.setIgnoreMouseEvents(true, { forward: true });
  });

  state.mainWindow.on("ready-to-show", () => {
    // Ensure click-through when window is ready
    state.mainWindow?.setIgnoreMouseEvents(true, { forward: true });
  });

  state.mainWindow.webContents.on(
    "did-fail-load",
    async (event, errorCode, errorDescription) => {
      console.error("Window failed to load:", errorCode, errorDescription);
      // Always try to load the built files on failure
      console.log("Attempting to load built files...");
      setTimeout(() => {
        state.mainWindow
          ?.loadFile(path.join(__dirname, "../dist/index.html"))
          .catch((error) => {
            console.error("Failed to load built files on retry:", error);
          });
      }, 1000);
    },
  );

  // Load the app - always load from built files
  console.log("Loading application from built files...");
  if (app.isPackaged) {
    state.mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  } else {
    state.mainWindow.loadURL("http://localhost:54321");
  }

  // Configure window behavior
  state.mainWindow.webContents.setZoomFactor(1);

  // if (isDev) {
  //   state.mainWindow.webContents.openDevTools();
  // }

  // Enhanced screen capture resistance
  state.mainWindow.setContentProtection(true);

  state.mainWindow.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
  });
  state.mainWindow.setAlwaysOnTop(true, "screen-saver", 1);

  // Additional screen capture resistance settings
  if (process.platform === "darwin") {
    // Configure window to be excluded from screenshots while remaining visible
    state.mainWindow.setHiddenInMissionControl(true);
    state.mainWindow.setWindowButtonVisibility(false);
    state.mainWindow.setBackgroundColor("#00000000");

    // Prevent window from being included in window switcher
    state.mainWindow.setSkipTaskbar(true);

    // Disable window shadow - this is key for screenshot exclusion
    state.mainWindow.setHasShadow(false);

    // Set the window level to highest priority to stay above all applications
    // Using 'screen-saver' level which is the highest window level
    state.mainWindow.setAlwaysOnTop(true, "screen-saver");
  }

  // Prevent the window from being captured by screen recording
  state.mainWindow.webContents.setBackgroundThrottling(false);
  state.mainWindow.webContents.setFrameRate(60);

  // Set up window listeners
  state.mainWindow.on("move", handleWindowMove);
  state.mainWindow.on("resize", handleWindowResize);
  state.mainWindow.on("closed", handleWindowClosed);

  // Enforce highest window level periodically to prevent other apps from overriding
  setInterval(() => {
    if (
      state.mainWindow &&
      !state.mainWindow.isDestroyed() &&
      state.isWindowVisible
    ) {
      state.mainWindow.setAlwaysOnTop(true, "screen-saver", 1);
      state.mainWindow.moveTop();
    }
  }, 500); // Check every 500ms

  // Main-process cursor hit-testing bypasses macOS { forward: true } I-beam drops
  // when Cass floats on top of a focused background text area/editor.
  if (hitState.pollTimer) clearInterval(hitState.pollTimer);
  hitState.lastIgnore = true;
  hitState.pollTimer = setInterval(syncMouseIgnoreState, 50);

  // Initialize window state
  const bounds = state.mainWindow.getBounds();
  state.windowPosition = { x: bounds.x, y: bounds.y };
  state.windowSize = { width: bounds.width, height: bounds.height };
  state.currentX = bounds.x;
  state.currentY = bounds.y;
  state.isWindowVisible = true;

  // Start ScreenCaptureKit protection for stronger screen recording protection
  if (process.platform === "darwin") {
    if (!state.screenCaptureHelper) {
      console.warn(
        "ScreenCaptureHelper not initialized. Screen capture protection will be disabled.",
      );
    } else {
      try {
        const success =
          await state.screenCaptureHelper.startScreenCaptureProtection(
            state.mainWindow,
          );
        if (!success) {
          console.warn(
            "Failed to start screen capture protection. App will continue without invisibility feature.",
          );
        } else {
          console.log("ScreenCaptureKit protection enabled successfully");
        }
      } catch (error) {
        console.warn("Error starting ScreenCaptureKit protection:", error);
        console.warn(
          "Continuing without screen capture protection. App will be visible in screen shares.",
        );
      }
    }
  } else {
    console.warn(
      "Screen capture protection is only available on macOS. Some features may not work as expected.",
    );
  }

  return state.mainWindow;
}

function handleWindowMove(): void {
  if (!state.mainWindow) return;
  const bounds = state.mainWindow.getBounds();
  state.windowPosition = { x: bounds.x, y: bounds.y };
  state.currentX = bounds.x;
  state.currentY = bounds.y;
}

function handleWindowResize(): void {
  if (!state.mainWindow) return;
  const bounds = state.mainWindow.getBounds();
  state.windowSize = { width: bounds.width, height: bounds.height };
}

function handleWindowClosed(): void {
  beforeSettings = null;
  if (hitState.pollTimer) {
    clearInterval(hitState.pollTimer);
    hitState.pollTimer = null;
  }
  hitState.toolbar = null;
  hitState.panel = null;
  hitState.menuPinned = false;
  hitState.dragActive = false;
  hitState.lastIgnore = null;
  state.mainWindow = null;
  state.isWindowVisible = false;
  state.windowPosition = null;
  state.windowSize = null;
}

// Window visibility functions
function hideMainWindow(): void {
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    const bounds = state.mainWindow.getBounds();
    state.windowPosition = { x: bounds.x, y: bounds.y };
    state.windowSize = { width: bounds.width, height: bounds.height };
    state.mainWindow.setIgnoreMouseEvents(true, { forward: true });
    state.mainWindow.setAlwaysOnTop(true, "screen-saver", 1);
    state.mainWindow.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
    });
    state.mainWindow.setOpacity(0);
    state.mainWindow.hide();
    state.isWindowVisible = false;
  }
}

function showMainWindow(): void {
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    if (state.windowPosition && state.windowSize) {
      state.mainWindow.setBounds({
        ...state.windowPosition,
        ...state.windowSize,
      });
    }
    // Ensure window starts non-interactive (click-through)
    state.mainWindow.setIgnoreMouseEvents(true, { forward: true });
    state.mainWindow.setAlwaysOnTop(true, "screen-saver", 1);
    state.mainWindow.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
    });
    state.mainWindow.setContentProtection(true);
    state.mainWindow.setOpacity(0);

    // Use showInactive on macOS to prevent focus stealing
    if (process.platform === "darwin") {
      state.mainWindow.showInactive();
    } else {
      state.mainWindow.show();
    }

    state.mainWindow.setOpacity(state.windowOpacity);
    state.isWindowVisible = true;
  }
}

function isWindowUsable(): boolean {
  return (
    state.isWindowVisible &&
    state.mainWindow?.isVisible() === true &&
    (state.mainWindow?.getOpacity() ?? 0) > 0
  );
}

function toggleMainWindow(): void {
  state.isWindowVisible ? hideMainWindow() : showMainWindow();
}

// Window movement functions
function moveWindowHorizontal(updateFn: (x: number) => number): void {
  if (!state.mainWindow) return;
  state.currentX = updateFn(state.currentX);
  state.mainWindow.setPosition(
    Math.round(state.currentX),
    Math.round(state.currentY),
  );
}

function moveWindowVertical(updateFn: (y: number) => number): void {
  if (!state.mainWindow) return;

  const newY = updateFn(state.currentY);
  // Allow window to go 2/3 off screen in either direction
  const maxUpLimit = (-(state.windowSize?.height || 0) * 2) / 3;
  const maxDownLimit =
    state.screenHeight + ((state.windowSize?.height || 0) * 2) / 3;

  // Only update if within bounds
  if (newY >= maxUpLimit && newY <= maxDownLimit) {
    state.currentY = newY;
    state.mainWindow.setPosition(
      Math.round(state.currentX),
      Math.round(state.currentY),
    );
  }
}

// Application control functions
function quitApplication(): void {
  console.log("Quit application requested via shortcut");
  app.quit();
}

// Keep ordinary toolbar measurements from shrinking the expanded settings window.
let beforeSettings: Electron.Rectangle | null = null;

export function setSettingsOpen(open: boolean): void {
  const win = state.mainWindow;
  if (!win || win.isDestroyed()) return;
  if (!open) {
    if (beforeSettings) win.setBounds(beforeSettings);
    beforeSettings = null;
    return;
  }
  if (beforeSettings) return;
  const bounds = win.getBounds();
  beforeSettings = bounds;
  const area = screen.getDisplayMatching(bounds).workArea;
  // Allow 64 px for the toolbar and 16 px below the settings panel.
  const height = Math.min(512 + 80, area.height);
  win.setBounds({
    ...bounds,
    height,
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
  });
}

// Window dimension functions
function setWindowDimensions(width: number, height: number): void {
  if (beforeSettings) return;
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    const [currentX, currentY] = state.mainWindow.getPosition();
    const primaryDisplay = screen.getPrimaryDisplay();
    const workArea = primaryDisplay.workAreaSize;
    const maxWidth = Math.min(620, Math.floor(workArea.width * 0.48));
    const newWidth = Math.min(Math.max(width + 16, 480), maxWidth);
    const clampedX = Math.max(
      0,
      Math.min(currentX, workArea.width - newWidth),
    );

    state.mainWindow.setBounds({
      x: clampedX,
      y: currentY,
      width: newWidth,
      height: Math.ceil(height),
    });
  }
}

// Environment setup
async function loadEnvVariables() {
  try {
    // No longer using dotenv for API key
    // Instead, check if we have a stored API key in our config file
    // Read config using the new store functions
    const storedApiKey = await getStoreValue("api-key");
    const effectiveModel = await getConfiguredModel();

    if (storedApiKey && effectiveModel) {
      // Set generic environment variables
      process.env.API_PROVIDER = "gemini"; // Always use gemini
      process.env.API_KEY = storedApiKey;
      process.env.API_MODEL = effectiveModel;

      console.log(
        `API configuration loaded: Provider=gemini, Model=${effectiveModel}`,
      );
    } else {
      console.log(
        "No API key found in user preferences. User will be prompted to enter one.",
      );

      // Since we're going to prompt the user for the API key, we can set up a one-time
      // check to notify the renderer that the API key is missing
      const checkForApiKey = () => {
        const mainWindow = getMainWindow();
        if (mainWindow) {
          mainWindow.webContents.send("api-key-missing");
        }
      };

      // Check after a short delay to ensure the window is ready
      setTimeout(checkForApiKey, 1000);
    }

    console.log("Environment setup complete:", {
      API_PROVIDER: process.env.API_PROVIDER,
      API_KEY: process.env.API_KEY ? "exists" : "missing",
      API_MODEL: process.env.API_MODEL,
    });
  } catch (error) {
    console.error("Error loading environment variables:", error);
  }
}

// Initialize application
async function initializeApp() {
  try {
    logToFile("=== App Initialization Started ===");
    logToFile(`App is packaged: ${app.isPackaged}`);
    logToFile(`App path: ${app.getAppPath()}`);

    await loadEnvVariables();
    const savedOpacity = await getStoreValue("window-opacity");
    if (typeof savedOpacity === "number" && !Number.isNaN(savedOpacity)) {
      state.windowOpacity = Math.max(0.2, Math.min(1.0, savedOpacity));
    }
    logToFile("Environment variables loaded");

    initializeHelpers();
    logToFile("Helpers initialized");

    initializeIpcHandlers({
      getConfiguredModel,
      getMainWindow: () => state.mainWindow,
      setWindowDimensions,
      getScreenshotQueue: () =>
        state.screenshotHelper?.getScreenshotQueue() || [],
      getExtraScreenshotQueue: () =>
        state.screenshotHelper?.getExtraScreenshotQueue() || [],
      processingHelper: state.processingHelper,
      takeScreenshot: async () => {
        if (!state.screenshotHelper) return "";
        const screenshot = await state.screenshotHelper.takeScreenshot();
        return screenshot;
      },
      toggleMainWindow,
      clearQueues: () => state.screenshotHelper?.clearQueues() || {},
      setView: (view) => state.screenshotHelper?.setView(view) || {},
      moveWindowLeft: () =>
        moveWindowHorizontal((x) =>
          Math.max(-(state.windowSize?.width || 0) / 2, x - state.step),
        ),
      moveWindowRight: () =>
        moveWindowHorizontal((x) =>
          Math.min(
            state.screenWidth - (state.windowSize?.width || 0) / 2,
            x + state.step,
          ),
        ),
      moveWindowUp: () => moveWindowVertical((y) => y - state.step),
      moveWindowDown: () => moveWindowVertical((y) => y + state.step),
      quitApplication,
      getView: () => state.screenshotHelper?.getView() || "initial",
      createWindow: async () => {
        if (!state.mainWindow) {
          return await createWindow();
        }
        return state.mainWindow;
      },
      PROCESSING_EVENTS: state.PROCESSING_EVENTS,
      setHasFollowedUp: (value) => {
        state.hasFollowedUp = value;
      },
      getAudioHelper,
      getRecordingStatus,
      startRecording,
      stopRecording,
      getAudioBase64,
      getGeminiLiveHelper,
      getWindowOpacity,
      setWindowOpacity,
      adjustWindowOpacity,
      getFileReferenceHelper,
      getNotesHelper,
      getShortcutsHelper: () => state.shortcutsHelper,
      getPinManager,
    });
    logToFile("IPC handlers initialized");

    await createWindow();
    logToFile("Main window created");

    const savedShortcuts = await getStoreValue("custom-shortcuts");
    const failedShortcuts =
      state.shortcutsHelper?.registerGlobalShortcuts(savedShortcuts) || [];
    if (failedShortcuts.length > 0) {
      logToFile(
        `[Shortcuts] WARNING: Could not register: ${failedShortcuts.join(", ")}`,
        "warn",
      );
    }
    logToFile("Global shortcuts registered");
  } catch (error) {
    logToFile(`Failed to initialize application: ${error}`);
    console.error("Failed to initialize application:", error);
    app.quit();
  }
}

// State getter/setter functions
function getMainWindow(): BrowserWindow | null {
  return state.mainWindow;
}

function getView(): "initial" | "response" | "followup" {
  return state.view;
}

function setView(view: "initial" | "response" | "followup"): void {
  state.view = view;
  state.screenshotHelper?.setView(view);
}

function getScreenshotHelper(): ScreenshotHelper | null {
  return state.screenshotHelper;
}

function getScreenshotQueue(): string[] {
  return state.screenshotHelper?.getScreenshotQueue() || [];
}

function getExtraScreenshotQueue(): string[] {
  return state.screenshotHelper?.getExtraScreenshotQueue() || [];
}

function clearQueues(): void {
  state.screenshotHelper?.clearQueues();
  setView("initial");
}

function cleanupAllFiles(): void {
  if (state.screenshotHelper) {
    state.screenshotHelper.cleanupAllScreenshots();
    console.log("All screenshots cleaned up via cleanup function");
  }

  if (state.audioHelper) {
    state.audioHelper.cleanupAllRecordings();
    console.log("All audio recordings cleaned up via cleanup function");
  }
}

async function takeScreenshot(): Promise<string> {
  if (!state.mainWindow) throw new Error("No main window available");
  return state.screenshotHelper?.takeScreenshot() || "";
}

function setHasFollowedUp(value: boolean): void {
  state.hasFollowedUp = value;
}

function getHasFollowedUp(): boolean {
  return state.hasFollowedUp;
}

// Function to get the configured model from the store
async function getConfiguredModel(): Promise<string> {
  try {
    // Use the exported getter (auto-migrate deprecated 2.5-flash)
    const model =
      (await getStoreValue("api-model")) || "gemini-3.5-flash-lite";
    if (model !== "gemini-2.5-flash") return model;
    // Preserve an explicit custom selection while migrating the old default.
    const custom = await getStoreValue("custom-models");
    return custom?.ai?.some((item: { value: string }) => item.value === model)
      ? model : "gemini-3.5-flash-lite";
  } catch (error) {
    console.error("Error getting configured model from store:", error);
    return "gemini-3.5-flash-lite"; // Return default on error
  }
}

// Audio helper accessor functions
function getAudioHelper(): AudioHelper | null {
  return state.audioHelper;
}

function getGeminiLiveHelper(): GeminiLiveHelper | null {
  return state.geminiLiveHelper;
}

const pinManager = new PinManager({
  get: async () => await getStoreValue("api-pin"),
  set: async (next) => {
    if (next === null) return await setStoreValue("api-pin", null);
    return await setStoreValue("api-pin", next);
  },
});

function getPinManager(): PinManager {
  return pinManager;
}

function getFileReferenceHelper(): FileReferenceHelper | null {
  return state.fileReferenceHelper;
}

function getNotesHelper(): NotesHelper | null {
  return state.notesHelper;
}

function getWindowOpacity(): number {
  return state.windowOpacity;
}

function setWindowOpacity(value: number): number {
  const clamped = Math.round(Math.max(0.2, Math.min(1.0, value)) * 100) / 100;
  state.windowOpacity = clamped;
  setStoreValue("window-opacity", clamped).catch(() => {});
  if (state.mainWindow && !state.mainWindow.isDestroyed() && state.isWindowVisible) {
    state.mainWindow.setOpacity(clamped);
  }
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    state.mainWindow.webContents.send("opacity-changed", clamped);
  }
  return clamped;
}

function adjustWindowOpacity(delta: number): number {
  return setWindowOpacity(state.windowOpacity + delta);
}

function getRecordingStatus(): { isRecording: boolean; recording?: any } {
  return state.audioHelper?.getRecordingStatus() || { isRecording: false };
}

async function startRecording(): Promise<{ success: boolean; error?: string }> {
  if (!state.audioHelper) {
    return { success: false, error: "Audio helper not initialized" };
  }
  return state.audioHelper.startRecording();
}

async function stopRecording(): Promise<{
  success: boolean;
  recording?: any;
  error?: string;
}> {
  if (!state.audioHelper) {
    return { success: false, error: "Audio helper not initialized" };
  }
  return state.audioHelper.stopRecording();
}

async function getAudioBase64(filePath: string): Promise<string> {
  if (!state.audioHelper) {
    throw new Error("Audio helper not initialized");
  }
  return state.audioHelper.getAudioBase64(filePath);
}

// Export state and functions for other modules
export {
  state,
  createWindow,
  hideMainWindow,
  showMainWindow,
  toggleMainWindow,
  setWindowDimensions,
  moveWindowHorizontal,
  moveWindowVertical,
  getMainWindow,
  getView,
  setView,
  getScreenshotHelper,
  getScreenshotQueue,
  getExtraScreenshotQueue,
  clearQueues,
  cleanupAllFiles,
  takeScreenshot,
  setHasFollowedUp,
  getHasFollowedUp,
  getConfiguredModel,
  isWindowUsable,
  getAudioHelper,
  getRecordingStatus,
  startRecording,
  stopRecording,
  getAudioBase64,
  logToFile,
};

logToFile("Cass app starting...");
app.whenReady().then(() => {
  logToFile("App is ready");
  initializeApp();
});

// Handle app events for proper cleanup
app.on("before-quit", async () => {
  logToFile("App is about to quit, cleaning up...");
  console.log(
    "App is about to quit, cleaning up ScreenCaptureKit protection, screenshots, and audio recordings...",
  );
  if (state.screenCaptureHelper) {
    await state.screenCaptureHelper.stopScreenCaptureProtection();
  }

  if (state.screenshotHelper) {
    state.screenshotHelper.cleanupAllScreenshots();
    console.log("All screenshots cleaned up");
  }

  // Clean up audio recordings
  if (state.geminiLiveHelper) {
    await state.geminiLiveHelper.stopLiveSession();
    console.log("Gemini Live session stopped");
  }

  if (state.audioHelper) {
    state.audioHelper.cleanupAllRecordings();
    console.log("Audio recordings cleaned up");
  }
});

app.on("window-all-closed", async () => {
  // Clean up screen capture protection
  if (state.screenCaptureHelper) {
    await state.screenCaptureHelper.stopScreenCaptureProtection();
  }

  if (state.screenshotHelper) {
    state.screenshotHelper.cleanupAllScreenshots();
    console.log("All screenshots cleaned up on window close");
  }

  // Clean up audio recordings
  if (state.geminiLiveHelper) {
    await state.geminiLiveHelper.stopLiveSession();
  }

  if (state.audioHelper) {
    state.audioHelper.cleanupAllRecordings();
    console.log("Audio recordings cleaned up on window close");
  }

  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow().catch((error) => {
      console.error("Failed to create window on activate:", error);
      app.quit();
    });
  }
});
