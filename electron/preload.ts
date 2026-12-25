console.log("Preload script starting...");

import { contextBridge, ipcRenderer } from "electron";

// Types for the exposed Electron API
interface ElectronAPI {
  updateContentDimensions: (dimensions: {
    width: number;
    height: number;
  }) => Promise<void>;
  clearStore: () => Promise<{ success: boolean; error?: string }>;
  // process
  getScreenshots: () => Promise<{
    success: boolean;
    previews?: Array<{ path: string; preview: string }> | null;
    error?: string;
  }>;
  onScreenshotTaken: (
    callback: (data: { path: string; preview: string }) => void,
  ) => () => void;
  onResetView: (callback: () => void) => () => void;
  onResponseStart: (callback: () => void) => () => void;
  onFollowUpStart: (callback: () => void) => () => void;
  onFollowUpSuccess: (callback: (data: any) => void) => () => void;
  onFollowUpError: (callback: (error: string) => void) => () => void;
  onFollowUpChunk: (
    callback: (data: { response: string }) => void,
  ) => () => void;
  onResponseError: (callback: (error: string) => void) => () => void;
  onResponseSuccess: (callback: (data: any) => void) => () => void;
  onResponseChunk: (
    callback: (data: { response: string }) => void,
  ) => () => void;
  // shortcuts
  toggleMainWindow: () => Promise<{ success: boolean; error?: string }>;
  triggerScreenshot: () => Promise<{ success: boolean; error?: string }>;
  triggerReset: () => Promise<{ success: boolean; error?: string }>;
  cancelProcessing: () => Promise<{ success: boolean; error?: string }>;
  // movement
  triggerMoveLeft: () => Promise<{ success: boolean; error?: string }>;
  triggerMoveRight: () => Promise<{ success: boolean; error?: string }>;
  triggerMoveUp: () => Promise<{ success: boolean; error?: string }>;
  triggerMoveDown: () => Promise<{ success: boolean; error?: string }>;
  setWindowPosition: (
    x: number,
    y: number,
  ) => Promise<{ success: boolean; error?: string }>;
  startWindowDrag: () => Promise<{ success: boolean; error?: string }>;
  stopWindowDrag: () => Promise<{ success: boolean; error?: string }>;
  getWindowOpacity: () => Promise<{ success: boolean; opacity: number }>;
  setWindowOpacity: (
    value: number,
  ) => Promise<{ success: boolean; opacity: number }>;
  adjustWindowOpacity: (
    delta: number,
  ) => Promise<{ success: boolean; opacity: number }>;
  onOpacityChanged: (callback: (opacity: number) => void) => () => void;
  // Reference files
  listRefFiles: () => Promise<{ success: boolean; files: any[] }>;
  addRefFiles: (
    defaultKind?: "ref" | "cv" | "jd",
  ) => Promise<{ success: boolean; files: any[]; error?: string }>;
  setRefFileKind: (payload: {
    id: string;
    kind: "ref" | "cv" | "jd";
  }) => Promise<{ success: boolean; files: any[] }>;
  toggleRefFile: (payload: {
    id: string;
    enabled?: boolean;
  }) => Promise<{ success: boolean; files: any[] }>;
  removeRefFile: (id: string) => Promise<{ success: boolean; files: any[] }>;
  sendRefFileToLive: (id: string) => Promise<{
    success: boolean;
    note?: string;
    files?: any[];
    error?: string;
  }>;
  // Notes & Recently Viewed
  listNotes: () => Promise<{ success: boolean; notes: any[] }>;
  saveNote: (payload: {
    id?: string;
    title: string;
    description: string;
    pinned?: boolean;
    keepAttachmentIds?: string[];
    newFilePaths?: string[];
  }) => Promise<{ success: boolean; note?: any; notes: any[]; error?: string }>;
  toggleNotePin: (payload: {
    id: string;
    pinned?: boolean;
  }) => Promise<{ success: boolean; note?: any; notes: any[] }>;
  markNoteViewed: (id: string) => Promise<{ success: boolean; notes: any[] }>;
  clearRecentNotes: () => Promise<{ success: boolean; notes: any[] }>;
  deleteNote: (id: string) => Promise<{ success: boolean; notes: any[] }>;
  pickNoteFiles: () => Promise<{
    success: boolean;
    files: Array<{
      name: string;
      mimeType: string;
      size: number;
      sourcePath: string;
    }>;
    error?: string;
  }>;
  openNoteAttachment: (payload: {
    noteId: string;
    attachmentId: string;
    reveal?: boolean;
  }) => Promise<{ success: boolean; error?: string }>;
  previewNoteAttachment: (payload: {
    noteId: string;
    attachmentId: string;
  }) => Promise<{
    success: boolean;
    kind?: "text" | "image" | "unsupported";
    name?: string;
    mimeType?: string;
    content?: string;
    truncated?: boolean;
    error?: string;
  }>;
  readClipboardText: () => Promise<{
    success: boolean;
    text: string;
    error?: string;
  }>;
  // Configurable hotkeys
  getShortcuts: () => Promise<{ success: boolean; bindings: Record<string, string> | null }>;
  setShortcuts: (
    bindings: Record<string, string>,
  ) => Promise<{ success: boolean; bindings?: Record<string, string>; error?: string }>;
  resetShortcuts: () => Promise<{
    success: boolean;
    bindings?: Record<string, string>;
    error?: string;
  }>;
  setShortcutCaptureMode: (active: boolean) => Promise<{ success: boolean }>;
  onShortcutsUpdated: (
    callback: (bindings: Record<string, string>) => void,
  ) => () => void;
  // API key 6-digit PIN protection
  getApiPinStatus: () => Promise<{ success: boolean; status: any }>;
  setApiPin: (pin: string) => Promise<{ success: boolean; status: any; error?: string }>;
  verifyApiPin: (pin: string) => Promise<{ success: boolean; status: any; error?: string }>;
  changeApiPin: (payload: {
    currentPin: string;
    newPin: string;
  }) => Promise<{ success: boolean; status: any; error?: string }>;
  removeApiPin: (currentPin: string) => Promise<{ success: boolean; status: any; error?: string }>;
  lockApiPin: () => Promise<{ success: boolean; status: any }>;
  // Live transcript & usage meter
  onLiveInputTranscript: (
    callback: (data: { text: string; timestamp: number }) => void,
  ) => () => void;
  getUsageStats: () => Promise<{ success: boolean; stats: any }>;
  resetUsageStats: () => Promise<{ success: boolean; stats: any }>;
  onUsageUpdated: (callback: (stats: any) => void) => () => void;
  // helper
  getPlatform: () => string;
  getStoreValue: (key: string) => Promise<any>;
  setStoreValue: (key: string, value: any) => Promise<void>;
  setApiConfig: (config: {
    apiKey: string;
    model: string;
    customModels?: Record<"ai" | "live", { value: string; label: string }[]>;
    liveModel?: string;
    liveAudioMode?: "system" | "mixed";
    thinkingLevel?: string;
    interviewRole?: string;
    codingLanguage?: string;
    vadMode?: "normal" | "calm" | "patient";
    maxOutputTokens?: number;
    silenceThreshold?: number;
  }) => Promise<{ success: boolean; error?: string }>;
  getApiConfig: () => Promise<{
    success: boolean;
    apiKey?: string;
    model?: string;
    customModels?: Record<"ai" | "live", { value: string; label: string }[]>;
    liveModel?: string;
    liveAudioMode?: "system" | "mixed";
    provider?: string;
    thinkingLevel?: string;
    interviewRole?: string;
    codingLanguage?: string;
    vadMode?: "normal" | "calm" | "patient";
    maxOutputTokens?: number;
    silenceThreshold?: number;
    error?: string;
  }>;
  onApiKeyUpdated: (callback: () => void) => () => void;
  onApiKeyMissing: (callback: () => void) => () => void;
  setIgnoreMouseEvents: () => Promise<{ success: boolean; error?: string }>;
  setInteractiveMouseEvents: () => Promise<{
    success: boolean;
    error?: string;
  }>;
  reportHitRegion: (payload: {
    kind: "toolbar" | "panel";
    rect: { x: number; y: number; width: number; height: number } | null;
  }) => Promise<{ success: boolean }>;
  setSettingsOpen: (open: boolean) => Promise<void>;
  setMenuPinned: (pinned: boolean) => Promise<{ success: boolean }>;
  // Audio recording
  startAudioRecording: () => Promise<{ success: boolean; error?: string }>;
  stopAudioRecording: () => Promise<{
    success: boolean;
    recording?: any;
    error?: string;
  }>;
  getAudioRecordingStatus: () => Promise<{
    success: boolean;
    isRecording: boolean;
    recording?: any;
    error?: string;
  }>;
  getAudioBase64: (filePath: string) => Promise<{
    success: boolean;
    audioBase64?: string;
    error?: string;
  }>;
  quitApplication: () => Promise<{ success: boolean; error?: string }>;
  onRecordingStopped: (callback: () => void) => () => void;
  log: (message: string) => Promise<{ success: boolean; error?: string }>;
  readLogs: () => Promise<{ success: boolean; logs: string; error?: string }>;
  getLogFilePath: () => Promise<{
    success: boolean;
    path?: string;
    error?: string;
  }>;
  getAppLogs: () => Promise<{
    success: boolean;
    logs: Array<{
      id: number;
      timestamp: string;
      level: "info" | "warn" | "error" | "api";
      source: string;
      message: string;
    }>;
  }>;
  clearAppLogs: () => Promise<{ success: boolean }>;
  getPermissionStatus: () => Promise<{
    success: boolean;
    mic: string;
    screen: string;
    platform?: string;
  }>;
  openPrivacySettings: (
    pane: "microphone" | "screen" | "audio",
  ) => Promise<{ success: boolean }>;
  onAppLogEntry: (
    callback: (entry: {
      id: number;
      timestamp: string;
      level: "info" | "warn" | "error" | "api";
      source: string;
      message: string;
    }) => void,
  ) => () => void;
  onLogToggle: (callback: () => void) => () => void;
  // Gemini Live
  toggleLiveAudio: () => Promise<{
    success: boolean;
    active: boolean;
    error?: string;
  }>;
  toggleLiveScreenWatch: () => Promise<{
    success: boolean;
    active: boolean;
    error?: string;
  }>;
  sendLiveSnapshot: () => Promise<{
    success: boolean;
    bytes?: number;
    error?: string;
  }>;
  getLiveStatus: () => Promise<any>;
  stopLiveSession: () => Promise<{ success: boolean }>;
  askFollowUpText: (payload: {
    question: string;
    previousResponse?: string;
  }) => Promise<{ success: boolean; error?: string }>;
  onLiveStatusChanged: (callback: (status: any) => void) => () => void;
}

export const PROCESSING_EVENTS = {
  // states for generating the initial solution
  INITIAL_START: "initial-start",
  RESPONSE_SUCCESS: "response-success",
  INITIAL_RESPONSE_ERROR: "response-error",
  RESET: "reset",
  RESPONSE_CHUNK: "response-chunk",

  // states for processing the debugging
  FOLLOW_UP_START: "follow-up-start",
  FOLLOW_UP_SUCCESS: "follow-up-success",
  FOLLOW_UP_ERROR: "follow-up-error",
  FOLLOW_UP_CHUNK: "follow-up-chunk",
} as const;

console.log("Preload script is running");

const electronAPI = {
  updateContentDimensions: (dimensions: { width: number; height: number }) =>
    ipcRenderer.invoke("update-content-dimensions", dimensions),
  clearStore: () => ipcRenderer.invoke("clear-store"),
  getScreenshots: () => ipcRenderer.invoke("get-screenshots"),
  toggleMainWindow: async () => {
    console.log("toggleMainWindow called from preload");
    try {
      const result = await ipcRenderer.invoke("toggle-window");
      console.log("toggle-window result:", result);
      return result;
    } catch (error) {
      console.error("Error in toggleMainWindow:", error);
      throw error;
    }
  },
  // Event listeners
  onScreenshotTaken: (
    callback: (data: { path: string; preview: string }) => void,
  ) => {
    const subscription = (_: any, data: { path: string; preview: string }) =>
      callback(data);
    ipcRenderer.on("screenshot-taken", subscription);
    return () => {
      ipcRenderer.removeListener("screenshot-taken", subscription);
    };
  },
  onResetView: (callback: () => void) => {
    const subscription = () => callback();
    ipcRenderer.on("reset-view", subscription);
    return () => {
      ipcRenderer.removeListener("reset-view", subscription);
    };
  },
  onResponseStart: (callback: () => void) => {
    const subscription = () => callback();
    ipcRenderer.on(PROCESSING_EVENTS.INITIAL_START, subscription);
    return () => {
      ipcRenderer.removeListener(PROCESSING_EVENTS.INITIAL_START, subscription);
    };
  },
  onFollowUpStart: (callback: () => void) => {
    const subscription = () => callback();
    ipcRenderer.on(PROCESSING_EVENTS.FOLLOW_UP_START, subscription);
    return () => {
      ipcRenderer.removeListener(
        PROCESSING_EVENTS.FOLLOW_UP_START,
        subscription,
      );
    };
  },
  onFollowUpSuccess: (callback: (data: any) => void) => {
    const subscription = (_: any, data: any) => callback(data);
    ipcRenderer.on(PROCESSING_EVENTS.FOLLOW_UP_SUCCESS, subscription);
    return () => {
      ipcRenderer.removeListener(
        PROCESSING_EVENTS.FOLLOW_UP_SUCCESS,
        subscription,
      );
    };
  },
  onFollowUpError: (callback: (error: string) => void) => {
    const subscription = (_: any, error: string) => callback(error);
    ipcRenderer.on(PROCESSING_EVENTS.FOLLOW_UP_ERROR, subscription);
    return () => {
      ipcRenderer.removeListener(
        PROCESSING_EVENTS.FOLLOW_UP_ERROR,
        subscription,
      );
    };
  },
  onFollowUpChunk: (callback: (data: { response: string }) => void) => {
    const subscription = (_: any, data: { response: string }) => callback(data);
    ipcRenderer.on(PROCESSING_EVENTS.FOLLOW_UP_CHUNK, subscription);
    return () => {
      ipcRenderer.removeListener(
        PROCESSING_EVENTS.FOLLOW_UP_CHUNK,
        subscription,
      );
    };
  },
  onResponseError: (callback: (error: string) => void) => {
    const subscription = (_: any, error: string) => callback(error);
    ipcRenderer.on(PROCESSING_EVENTS.INITIAL_RESPONSE_ERROR, subscription);
    return () => {
      ipcRenderer.removeListener(
        PROCESSING_EVENTS.INITIAL_RESPONSE_ERROR,
        subscription,
      );
    };
  },
  onResponseSuccess: (callback: (data: any) => void) => {
    const subscription = (_: any, data: any) => callback(data);
    ipcRenderer.on(PROCESSING_EVENTS.RESPONSE_SUCCESS, subscription);
    return () => {
      ipcRenderer.removeListener(
        PROCESSING_EVENTS.RESPONSE_SUCCESS,
        subscription,
      );
    };
  },
  triggerScreenshot: () => ipcRenderer.invoke("trigger-screenshot"),
  triggerReset: () => ipcRenderer.invoke("trigger-reset"),
  cancelProcessing: () => ipcRenderer.invoke("cancel-processing"),
  triggerMoveLeft: () => ipcRenderer.invoke("trigger-move-left"),
  triggerMoveRight: () => ipcRenderer.invoke("trigger-move-right"),
  triggerMoveUp: () => ipcRenderer.invoke("trigger-move-up"),
  triggerMoveDown: () => ipcRenderer.invoke("trigger-move-down"),
  setWindowPosition: (x: number, y: number) =>
    ipcRenderer.invoke("set-window-position", x, y),
  startWindowDrag: () => ipcRenderer.invoke("start-window-drag"),
  stopWindowDrag: () => ipcRenderer.invoke("stop-window-drag"),
  getWindowOpacity: () => ipcRenderer.invoke("get-window-opacity"),
  setWindowOpacity: (value: number) =>
    ipcRenderer.invoke("set-window-opacity", value),
  adjustWindowOpacity: (delta: number) =>
    ipcRenderer.invoke("adjust-window-opacity", delta),
  onOpacityChanged: (callback: (opacity: number) => void) => {
    const subscription = (_: any, opacity: number) => callback(opacity);
    ipcRenderer.on("opacity-changed", subscription);
    return () => ipcRenderer.removeListener("opacity-changed", subscription);
  },
  // Reference files
  listRefFiles: () => ipcRenderer.invoke("list-ref-files"),
  addRefFiles: (defaultKind?: "ref" | "cv" | "jd") =>
    ipcRenderer.invoke("add-ref-files", defaultKind),
  setRefFileKind: (payload: { id: string; kind: "ref" | "cv" | "jd" }) =>
    ipcRenderer.invoke("set-ref-file-kind", payload),
  toggleRefFile: (payload: { id: string; enabled?: boolean }) =>
    ipcRenderer.invoke("toggle-ref-file", payload),
  removeRefFile: (id: string) => ipcRenderer.invoke("remove-ref-file", id),
  sendRefFileToLive: (id: string) =>
    ipcRenderer.invoke("send-ref-file-to-live", id),
  // Notes & Recently Viewed
  listNotes: () => ipcRenderer.invoke("notes-list"),
  saveNote: (payload: {
    id?: string;
    title: string;
    description: string;
    pinned?: boolean;
    keepAttachmentIds?: string[];
    newFilePaths?: string[];
  }) => ipcRenderer.invoke("notes-save", payload),
  toggleNotePin: (payload: { id: string; pinned?: boolean }) =>
    ipcRenderer.invoke("notes-toggle-pin", payload),
  markNoteViewed: (id: string) => ipcRenderer.invoke("notes-mark-viewed", id),
  clearRecentNotes: () => ipcRenderer.invoke("notes-clear-recent"),
  deleteNote: (id: string) => ipcRenderer.invoke("notes-delete", id),
  pickNoteFiles: () => ipcRenderer.invoke("notes-pick-files"),
  openNoteAttachment: (payload: {
    noteId: string;
    attachmentId: string;
    reveal?: boolean;
  }) => ipcRenderer.invoke("notes-open-attachment", payload),
  previewNoteAttachment: (payload: { noteId: string; attachmentId: string }) =>
    ipcRenderer.invoke("notes-preview-attachment", payload),
  readClipboardText: () => ipcRenderer.invoke("read-clipboard-text"),
  // Configurable hotkeys
  getShortcuts: () => ipcRenderer.invoke("get-shortcuts"),
  setShortcuts: (bindings: Record<string, string>) =>
    ipcRenderer.invoke("set-shortcuts", bindings),
  resetShortcuts: () => ipcRenderer.invoke("reset-shortcuts"),
  setShortcutCaptureMode: (active: boolean) =>
    ipcRenderer.invoke("set-shortcut-capture-mode", active),
  onShortcutsUpdated: (
    callback: (bindings: Record<string, string>) => void,
  ) => {
    const subscription = (_: any, bindings: Record<string, string>) =>
      callback(bindings);
    ipcRenderer.on("shortcuts-updated", subscription);
    return () => ipcRenderer.removeListener("shortcuts-updated", subscription);
  },
  // API key 6-digit PIN protection
  getApiPinStatus: () => ipcRenderer.invoke("get-api-pin-status"),
  setApiPin: (pin: string) => ipcRenderer.invoke("set-api-pin", pin),
  verifyApiPin: (pin: string) => ipcRenderer.invoke("verify-api-pin", pin),
  changeApiPin: (payload: { currentPin: string; newPin: string }) =>
    ipcRenderer.invoke("change-api-pin", payload),
  removeApiPin: (currentPin: string) =>
    ipcRenderer.invoke("remove-api-pin", currentPin),
  lockApiPin: () => ipcRenderer.invoke("lock-api-pin"),
  // Live transcript & usage meter
  onLiveInputTranscript: (
    callback: (data: { text: string; timestamp: number }) => void,
  ) => {
    const subscription = (
      _: any,
      data: { text: string; timestamp: number },
    ) => callback(data);
    ipcRenderer.on("live-input-transcript", subscription);
    return () =>
      ipcRenderer.removeListener("live-input-transcript", subscription);
  },
  getUsageStats: () => ipcRenderer.invoke("get-usage-stats"),
  resetUsageStats: () => ipcRenderer.invoke("reset-usage-stats"),
  onUsageUpdated: (callback: (stats: any) => void) => {
    const subscription = (_: any, stats: any) => callback(stats);
    ipcRenderer.on("usage-updated", subscription);
    return () => ipcRenderer.removeListener("usage-updated", subscription);
  },
  startUpdate: () => ipcRenderer.invoke("start-update"),
  installUpdate: () => ipcRenderer.invoke("install-update"),
  onUpdateAvailable: (callback: (info: any) => void) => {
    const subscription = (_: any, info: any) => callback(info);
    ipcRenderer.on("update-available", subscription);
    return () => {
      ipcRenderer.removeListener("update-available", subscription);
    };
  },
  onUpdateDownloaded: (callback: (info: any) => void) => {
    const subscription = (_: any, info: any) => callback(info);
    ipcRenderer.on("update-downloaded", subscription);
    return () => {
      ipcRenderer.removeListener("update-downloaded", subscription);
    };
  },
  getPlatform: () => process.platform,
  getStoreValue: (key: string) => ipcRenderer.invoke("get-store-value", key),
  setStoreValue: (key: string, value: any) =>
    ipcRenderer.invoke("set-store-value", key, value),
  setApiConfig: (config: { apiKey: string; model: string }) =>
    ipcRenderer.invoke("set-api-config", config),
  getApiConfig: () => ipcRenderer.invoke("get-api-config"),
  onApiKeyUpdated: (callback: () => void) => {
    const subscription = () => callback();
    ipcRenderer.on("api-key-updated", subscription);
    return () => {
      ipcRenderer.removeListener("api-key-updated", subscription);
    };
  },
  onApiKeyMissing: (callback: () => void) => {
    const subscription = () => callback();
    ipcRenderer.on("api-key-missing", subscription);
    return () => ipcRenderer.removeListener("api-key-missing", subscription);
  },
  setIgnoreMouseEvents: () => ipcRenderer.invoke("set-ignore-mouse-events"),
  setInteractiveMouseEvents: () =>
    ipcRenderer.invoke("set-interactive-mouse-events"),
  reportHitRegion: (payload: {
    kind: "toolbar" | "panel";
    rect: { x: number; y: number; width: number; height: number } | null;
  }) => ipcRenderer.invoke("report-hit-region", payload),
  setSettingsOpen: (open: boolean) => ipcRenderer.invoke("set-settings-open", open),
  setMenuPinned: (pinned: boolean) =>
    ipcRenderer.invoke("set-menu-pinned", pinned),
  // Audio recording methods
  startAudioRecording: () => ipcRenderer.invoke("start-audio-recording"),
  stopAudioRecording: () => ipcRenderer.invoke("stop-audio-recording"),
  getAudioRecordingStatus: () =>
    ipcRenderer.invoke("get-audio-recording-status"),
  getAudioBase64: (filePath: string) =>
    ipcRenderer.invoke("get-audio-base64", filePath),
  quitApplication: () => ipcRenderer.invoke("quit-application"),
  onRecordingStopped: (callback: () => void) => {
    const subscription = () => callback();
    ipcRenderer.on("recording-stopped", subscription);
    return () => ipcRenderer.removeListener("recording-stopped", subscription);
  },
  onResponseChunk: (callback: (data: { response: string }) => void) => {
    const subscription = (_: any, data: { response: string }) => callback(data);
    ipcRenderer.on(PROCESSING_EVENTS.RESPONSE_CHUNK, subscription);
    return () => {
      ipcRenderer.removeListener(
        PROCESSING_EVENTS.RESPONSE_CHUNK,
        subscription,
      );
    };
  },
  // Logging method
  log: (message: string) => ipcRenderer.invoke("log-to-file", message),
  readLogs: () => ipcRenderer.invoke("read-logs"),
  getLogFilePath: () => ipcRenderer.invoke("get-log-file-path"),
  getAppLogs: () => ipcRenderer.invoke("get-app-logs"),
  clearAppLogs: () => ipcRenderer.invoke("clear-app-logs"),
  getPermissionStatus: () => ipcRenderer.invoke("get-permission-status"),
  openPrivacySettings: (pane: "microphone" | "screen" | "audio") =>
    ipcRenderer.invoke("open-privacy-settings", pane),
  onAppLogEntry: (callback: (entry: any) => void) => {
    const subscription = (_: any, entry: any) => callback(entry);
    ipcRenderer.on("app-log-entry", subscription);
    return () => ipcRenderer.removeListener("app-log-entry", subscription);
  },
  onLogToggle: (callback: () => void) => {
    const subscription = () => callback();
    ipcRenderer.on("toggle-logs", subscription);
    return () => ipcRenderer.removeListener("toggle-logs", subscription);
  },
  // Gemini Live methods
  toggleLiveAudio: () => ipcRenderer.invoke("toggle-live-audio"),
  toggleLiveScreenWatch: () => ipcRenderer.invoke("toggle-live-screen-watch"),
  sendLiveSnapshot: () => ipcRenderer.invoke("send-live-snapshot"),
  getLiveStatus: () => ipcRenderer.invoke("get-live-status"),
  stopLiveSession: () => ipcRenderer.invoke("stop-live-session"),
  askFollowUpText: (payload: { question: string; previousResponse?: string }) =>
    ipcRenderer.invoke("ask-follow-up-text", payload),
  onLiveStatusChanged: (callback: (status: any) => void) => {
    const subscription = (_: any, status: any) => callback(status);
    ipcRenderer.on("live-status-changed", subscription);
    return () =>
      ipcRenderer.removeListener("live-status-changed", subscription);
  },
} as ElectronAPI;

// Before exposing the API
console.log(
  "About to expose electronAPI with methods:",
  Object.keys(electronAPI),
);

// Add this focus restoration handler
window.addEventListener("focus", () => {
  console.log("Window focused");
});

// Expose the API to the renderer process
contextBridge.exposeInMainWorld("electronAPI", electronAPI);

// Expose platform info
contextBridge.exposeInMainWorld("platform", process.platform);

// Log that preload is complete
console.log("Preload script completed");
