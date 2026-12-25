/// <reference types="vite/client" />

// Extend the Window interface
interface Window {
  __IS_INITIALIZED__: boolean;
  electronAPI: {
    setSettingsOpen: (open: boolean) => Promise<void>;
    getShortcuts: () => Promise<{ success: boolean; bindings: Record<string, string> | null }>;
    setShortcuts: (
      bindings: Record<string, string>
    ) => Promise<{ success: boolean; bindings?: Record<string, string>; error?: string }>;
    resetShortcuts: () => Promise<{
      success: boolean;
      bindings?: Record<string, string>;
      error?: string;
    }>;
    setShortcutCaptureMode: (active: boolean) => Promise<{ success: boolean }>;
    onShortcutsUpdated: (
      callback: (bindings: Record<string, string>) => void
    ) => () => void;
    getApiPinStatus: () => Promise<{ success: boolean; status: any }>;
    setApiPin: (pin: string) => Promise<{ success: boolean; status: any; error?: string }>;
    verifyApiPin: (pin: string) => Promise<{ success: boolean; status: any; error?: string }>;
    changeApiPin: (payload: {
      currentPin: string;
      newPin: string;
    }) => Promise<{ success: boolean; status: any; error?: string }>;
    removeApiPin: (currentPin: string) => Promise<{ success: boolean; status: any; error?: string }>;
    lockApiPin: () => Promise<{ success: boolean; status: any }>;
    log: (message: string) => Promise<{ success: boolean; error?: string }>;
    quitApplication: () => Promise<{ success: boolean; error?: string }>;
    onRecordingStopped: (callback: () => void) => () => void;
    onLogToggle: (callback: () => void) => () => void;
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
      callback: (data: { path: string; preview: string }) => void
    ) => () => void;
    onResetView: (callback: () => void) => () => void;
    onResponseStart: (callback: () => void) => () => void;
    onFollowUpStart: (callback: () => void) => () => void;
    onFollowUpSuccess: (callback: (data: any) => void) => () => void;
    onResponseError: (callback: (error: string) => void) => () => void;
    onResponseSuccess: (callback: (data: any) => void) => () => void;
    onFollowUpError: (callback: (error: string) => void) => () => void;
    onFollowUpChunk: (
      callback: (data: { response: string }) => void
    ) => () => void;
    onResponseChunk: (
      callback: (data: { response: string }) => void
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
    // helper
    getPlatform: () => string;
    getStoreValue: (key: string) => Promise<any>;
    setStoreValue: (key: string, value: any) => Promise<void>;
    setApiConfig: (config: {
      customModels?: Record<"ai" | "live", { value: string; label: string }[]>;
      liveModel?: string;
      liveAudioMode?: "system" | "mixed";
      thinkingLevel?: string;
      maxOutputTokens?: number;
      silenceThreshold?: number;
      apiKey: string;
      model: string;
    }) => Promise<{ success: boolean; error?: string }>;
    getApiConfig: () => Promise<{
      success: boolean;
      apiKey?: string;
      model?: string;
      silenceThreshold?: number;
      provider?: string;
      error?: string;
    }>;
    onApiKeyUpdated: (callback: () => void) => () => void;
    onApiKeyMissing: (callback: () => void) => () => void;
    setIgnoreMouseEvents: () => Promise<{ success: boolean; error?: string }>;
    setInteractiveMouseEvents: () => Promise<{
      success: boolean;
      error?: string;
    }>;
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
  };

  electron?: {
    ipcRenderer: {
      on: (channel: string, func: (...args: any[]) => void) => void;
      removeListener: (channel: string, func: (...args: any[]) => void) => void;
    };
  };
}
