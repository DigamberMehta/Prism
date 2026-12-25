import { listeningModel } from "./StreamingSession";
import { DIRECT_AUDIO_MODE_ID, DEFAULT_SILENCE_THRESHOLD } from "./StandardAudioSession";
import { DEFAULT_LIVE_MODEL } from "./TextLiveSession";
import {
  getStoreValue,
  setStoreValue,
  logToFile,
  getAppLogs,
  clearAppLogs,
  getUsageStats,
  resetUsageStats,
  updateHitRegion,
  setMenuPinned,
  setSettingsOpen,
  setDragActive,
  notifyIgnoreState,
  HitRect,
} from "./main";

import { initializeIpcHandlerDeps } from "./main";
import { clipboard, ipcMain, screen, shell, systemPreferences } from "electron";

export function initializeIpcHandlers(deps: initializeIpcHandlerDeps): void {
  console.log("Initializing IPC handlers");

  ipcMain.handle("get-api-config", async () => {
    try {
      const apiKey = await getStoreValue("api-key");
      const model = await deps.getConfiguredModel();
      const customModels = await getStoreValue("custom-models");
      const rawListening = await getStoreValue("listening-model");
      const liveModel =
        rawListening === DIRECT_AUDIO_MODE_ID
          ? DIRECT_AUDIO_MODE_ID
          : listeningModel(rawListening, await getStoreValue("live-model"));
      const rawThreshold = Number(
        (await getStoreValue("direct-silence-threshold")) ??
          DEFAULT_SILENCE_THRESHOLD,
      );
      const silenceThreshold = Number.isFinite(rawThreshold)
        ? Math.max(0.002, Math.min(0.05, rawThreshold))
        : DEFAULT_SILENCE_THRESHOLD;
      const liveAudioMode =
        (await getStoreValue("live-audio-mode")) || "system";
      const thinkingLevel =
        (await getStoreValue("thinking-level")) || "medium";
      const interviewRole =
        (await getStoreValue("interview-role")) || "Full Stack";
      const codingLanguage =
        (await getStoreValue("coding-language")) || "Java";
      const vadMode =
        (await getStoreValue("vad-mode")) || "calm";
      const rawMaxTokens = Number(
        (await getStoreValue("max-output-tokens")) ?? 1500,
      );
      const maxOutputTokens = Math.max(
        500,
        Math.min(8000, Math.round((Number.isFinite(rawMaxTokens) ? rawMaxTokens : 1500) / 500) * 500),
      );

      process.env.INTERVIEW_ROLE = interviewRole;
      process.env.CODING_LANGUAGE = codingLanguage;
      process.env.MAX_OUTPUT_TOKENS = String(maxOutputTokens);

      if (!apiKey) {
        return {
          success: false,
          error: "API key not found",
          customModels,
          model,
          liveModel,
          liveAudioMode,
          thinkingLevel,
          interviewRole,
          codingLanguage,
          vadMode,
          maxOutputTokens,
          silenceThreshold,
        };
      }

      return {
        success: true,
        customModels,
        apiKey,
        model,
        liveModel,
        liveAudioMode,
        thinkingLevel,
        interviewRole,
        codingLanguage,
        vadMode,
        maxOutputTokens,
        silenceThreshold,
      };
    } catch (error) {
      console.error("Error getting API config:", error);
      return { success: false, error: "Failed to retrieve API config" };
    }
  });

  // New handler for generic API configuration
  ipcMain.handle(
    "set-api-config",
    async (
      _event,
      config: {
        customModels?: Record<"ai" | "live", { value: string; label: string }[]>;
        apiKey: string;
        model: string;
        liveModel?: string;
        liveAudioMode?: "system" | "mixed";
        thinkingLevel?: string;
        interviewRole?: string;
        codingLanguage?: string;
        vadMode?: "normal" | "calm" | "patient";
        maxOutputTokens?: number;
        silenceThreshold?: number;
      },
    ) => {
      try {
        const {
          apiKey,
          model,
          liveModel,
          liveAudioMode,
          thinkingLevel,
          interviewRole,
          codingLanguage,
          vadMode,
          maxOutputTokens,
          silenceThreshold,
        } = config;

        if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
          return { success: false, error: "Invalid API key" };
        }

        if (!model || typeof model !== "string") {
          return { success: false, error: "Invalid model selection" };
        }

        // Enforce 6-digit PIN when the API key is being changed (model/config tweaks remain free)
        const existingKey = ((await getStoreValue("api-key")) || "").trim();
        const incomingKey = apiKey.trim();
        const pinManager = deps.getPinManager();
        if (existingKey !== incomingKey) {
          const allowed = await pinManager.isUnlockedForApiKeyChange();
          if (!allowed) {
            const pinStatus = await pinManager.getStatus();
            return {
              success: false,
              pinRequired: true,
              pinStatus,
              error: pinStatus.locked
                ? `API key locked. Try again in ${pinStatus.remainingSeconds}s.`
                : "Unlock with your 6-digit PIN to change the API key.",
            };
          }
        }

        const { customModels } = config;
        if (customModels !== undefined) {
          for (const list of [customModels.ai, customModels.live]) {
            if (!Array.isArray(list) || !list.every(item =>
              typeof item?.value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(item.value) &&
              typeof item.label === "string" && item.label.trim() && item.label.length <= 128
            )) return { success: false, error: "Invalid custom model" };
          }
          if (!(await setStoreValue("custom-models", customModels))) {
            return { success: false, error: "Could not save custom models" };
          }
        }

        const successKey = await setStoreValue("api-key", apiKey.trim());
        const successModel = await setStoreValue("api-model", model);
        const successLiveModel = liveModel
          ? await setStoreValue("listening-model", liveModel)
          : true;
        const successLiveAudioMode = liveAudioMode
          ? await setStoreValue("live-audio-mode", liveAudioMode)
          : true;
        const successThinkingLevel = thinkingLevel
          ? await setStoreValue("thinking-level", thinkingLevel)
          : true;
        const successRole = interviewRole
          ? await setStoreValue("interview-role", interviewRole)
          : true;
        const successLang = codingLanguage
          ? await setStoreValue("coding-language", codingLanguage)
          : true;
        const clampedMaxTokens =
          typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens)
            ? Math.max(500, Math.min(8000, Math.round(maxOutputTokens / 500) * 500))
            : undefined;
        const successVad = vadMode
          ? await setStoreValue("vad-mode", vadMode)
          : true;
        const successMaxTokens =
          clampedMaxTokens !== undefined
            ? await setStoreValue("max-output-tokens", clampedMaxTokens)
            : true;

        const clampedThreshold =
          typeof silenceThreshold === "number" && Number.isFinite(silenceThreshold)
            ? Math.round(Math.max(0.002, Math.min(0.05, silenceThreshold)) * 10000) / 10000
            : undefined;
        const successThreshold =
          clampedThreshold !== undefined
            ? await setStoreValue("direct-silence-threshold", clampedThreshold)
            : true;

        if (
          !successKey ||
          !successModel ||
          !successLiveModel ||
          !successLiveAudioMode ||
          !successThinkingLevel ||
          !successRole ||
          !successLang ||
          !successVad ||
          !successMaxTokens ||
          !successThreshold
        ) {
          console.error(
            "Failed to save one or more API config values to store.",
          );
          return { success: false, error: "Could not save configuration" };
        }

        // Set environment variables based on provider
        process.env.API_KEY = apiKey.trim();
        process.env.MODEL = model;
        if (liveModel) {
          process.env.LIVE_MODEL = liveModel;
          // Seamlessly switch the running Live session to the new model (old session is
          // always stopped first so no billed audio session remains behind a text choice).
          const live = deps.getGeminiLiveHelper();
          if (live?.getStatus().isLiveAudioActive && live.getStatus().model !== liveModel) {
            await live.switchModel();
          }
        }
        if (thinkingLevel) {
          process.env.THINKING_LEVEL = thinkingLevel;
        }
        if (interviewRole) {
          process.env.INTERVIEW_ROLE = interviewRole;
        }
        if (codingLanguage) {
          process.env.CODING_LANGUAGE = codingLanguage;
        }
        if (clampedMaxTokens !== undefined) {
          process.env.MAX_OUTPUT_TOKENS = String(clampedMaxTokens);
        }
        if (interviewRole || codingLanguage) {
          deps.getGeminiLiveHelper()?.updateSessionPreferences({
            role: interviewRole,
            codingLanguage,
          });
        }
        if (clampedThreshold !== undefined) {
          deps.getGeminiLiveHelper()?.updateSilenceThreshold(clampedThreshold);
        }
        if (vadMode) {
          deps.getGeminiLiveHelper()?.updateVadMode(vadMode);
        }
        if (thinkingLevel || clampedMaxTokens !== undefined) {
          deps.getGeminiLiveHelper()?.updateGenerationConfig({
            thinkingLevel,
            maxOutputTokens: clampedMaxTokens,
          });
        }

        // Re-lock API key after a successful key change
        if (existingKey !== incomingKey) {
          pinManager.lock();
        }

        // Notify that the config has been updated
        logToFile(
          `[API] Config updated (model=${model}, liveModel=${liveModel || "unchanged"}, role=${interviewRole || "unchanged"}, lang=${codingLanguage || "unchanged"}, vad=${vadMode || "unchanged"}, thinking=${thinkingLevel || "unchanged"})`,
          "api",
        );
        const mainWindow = deps.getMainWindow();
        if (mainWindow) {
          mainWindow.webContents.send("api-key-updated");
        }

        return { success: true };
      } catch (error) {
        console.error("Error setting API configuration:", error);
        return { success: false, error: "Failed to save configuration" };
      }
    },
  );

  ipcMain.handle("get-screenshot-queue", () => {
    return deps.getScreenshotQueue();
  });

  ipcMain.handle("get-extra-screenshot-queue", () => {
    return deps.getExtraScreenshotQueue();
  });

  // Screenshot processing handlers
  ipcMain.handle("process-screenshots", async () => {
    await deps.processingHelper?.processScreenshots();
  });

  // Window dimension handlers
  ipcMain.handle(
    "update-content-dimensions",
    async (_, { width, height }: { width: number; height: number }) => {
      if (width && height) {
        deps.setWindowDimensions(width, height);
      }
    },
  );

  ipcMain.handle(
    "set-window-dimensions",
    (_, width: number, height: number) => {
      deps.setWindowDimensions(width, height);
    },
  );

  // Screenshot management handlers
  ipcMain.handle("get-screenshots", async () => {
    try {
      let previews = [];
      const currentView = deps.getView();

      if (currentView === "initial") {
        const queue = deps.getScreenshotQueue();
        previews = await Promise.all(
          queue.map(async (path) => ({
            path,
          })),
        );
      } else {
        const extraQueue = deps.getExtraScreenshotQueue();
        previews = await Promise.all(
          extraQueue.map(async (path) => ({
            path,
          })),
        );
      }

      return previews;
    } catch (error) {
      console.error("Error getting screenshots:", error);
      throw error;
    }
  });

  // Screenshot trigger handlers
  ipcMain.handle("trigger-screenshot", async () => {
    const mainWindow = deps.getMainWindow();
    if (mainWindow) {
      try {
        const screenshotPath = await deps.takeScreenshot();
        mainWindow.webContents.send("screenshot-taken", {
          path: screenshotPath,
        });
        return { success: true };
      } catch (error) {
        console.error("Error triggering screenshot:", error);
        return { error: "Failed to trigger screenshot" };
      }
    }
    return { error: "No main window available" };
  });

  ipcMain.handle("take-screenshot", async () => {
    try {
      const screenshotPath = await deps.takeScreenshot();
      return { success: true, path: screenshotPath };
    } catch (error) {
      console.error("Error taking screenshot:", error);
      return { success: false, error: String(error) };
    }
  });

  // Cancel processing handler
  ipcMain.handle("cancel-processing", () => {
    deps.getGeminiLiveHelper()?.resetConversation();
    deps.processingHelper?.resetProcessing();
    return { success: true };
  });

  // Gemini Live handlers (continuous audio + snapshot + continuous screen watch)
  ipcMain.handle("toggle-live-audio", async () => {
    try {
      const liveHelper = deps.getGeminiLiveHelper();
      if (!liveHelper) {
        return {
          success: false,
          active: false,
          error: "GeminiLiveHelper not initialized",
        };
      }
      return await liveHelper.toggleLiveAudio();
    } catch (error) {
      console.error("Error toggling live audio:", error);
      return { success: false, active: false, error: String(error) };
    }
  });

  ipcMain.handle("toggle-live-screen-watch", async () => {
    try {
      const liveHelper = deps.getGeminiLiveHelper();
      if (!liveHelper) {
        return {
          success: false,
          active: false,
          error: "GeminiLiveHelper not initialized",
        };
      }
      return await liveHelper.toggleScreenWatch();
    } catch (error) {
      console.error("Error toggling live screen watch:", error);
      return { success: false, active: false, error: String(error) };
    }
  });

  ipcMain.handle("send-live-snapshot", async () => {
    try {
      const liveHelper = deps.getGeminiLiveHelper();
      if (!liveHelper) {
        return { success: false, error: "GeminiLiveHelper not initialized" };
      }
      return await liveHelper.sendSnapshot();
    } catch (error) {
      console.error("Error sending live snapshot:", error);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle("get-live-status", () => {
    const liveHelper = deps.getGeminiLiveHelper();
    return liveHelper
      ? liveHelper.getStatus()
      : {
          isLiveAudioActive: false,
          isScreenWatchActive: false,
          isConnected: false,
          model: DEFAULT_LIVE_MODEL,
          audioMode: "system",
          responseMode: "TEXT",
          framesSent: 0,
          framesSkipped: 0,
        };
  });

  ipcMain.handle("stop-live-session", async () => {
    const liveHelper = deps.getGeminiLiveHelper();
    await liveHelper?.stopLiveSession();
    return { success: true };
  });

  ipcMain.handle(
    "ask-follow-up-text",
    async (
      _event,
      payload: { question: string; previousResponse?: string },
    ) => {
      try {
        const question = payload?.question?.trim();
        if (!question) {
          return { success: false, error: "Question cannot be empty" };
        }
        // Prefer Gemini Live session when active (preserves live audio + screen context)
        const liveHelper = deps.getGeminiLiveHelper();
        if (liveHelper?.getStatus().isLiveAudioActive) {
          return await liveHelper.askFollowUpText(question);
        }
        if (!deps.processingHelper) {
          return { success: false, error: "ProcessingHelper not initialized" };
        }
        return await deps.processingHelper.askFollowUpText(
          question,
          payload?.previousResponse,
        );
      } catch (error) {
        console.error("Error in ask-follow-up-text:", error);
        return { success: false, error: String(error) };
      }
    },
  );

  // Audio recording handlers
  ipcMain.handle("start-audio-recording", async () => {
    try {
      const result = await deps.startRecording();
      return { ...result };
    } catch (error) {
      console.error("Error starting audio recording:", error);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle("stop-audio-recording", async () => {
    try {
      const result = await deps.stopRecording();
      return { ...result };
    } catch (error) {
      console.error("Error stopping audio recording:", error);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle("get-audio-recording-status", () => {
    try {
      const status = deps.getRecordingStatus();
      return {
        success: true,
        isRecording: status.isRecording,
        recording: status.recording,
      };
    } catch (error) {
      console.error("Error getting audio recording status:", error);
      return { success: false, error: String(error), isRecording: false };
    }
  });

  ipcMain.handle("get-audio-base64", async (_event, filePath: string) => {
    try {
      const audioBase64 = await deps.getAudioBase64(filePath);
      return { success: true, audioBase64 };
    } catch (error) {
      console.error("Error getting audio base64:", error);
      return { success: false, error: String(error), audioBase64: null };
    }
  });

  // Window management handlers
  ipcMain.handle("toggle-window", () => {
    try {
      deps.toggleMainWindow();
      // Reset mouse events when toggling window
      const mainWindow = deps.getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        try {
          mainWindow.setIgnoreMouseEvents(false);
          mainWindow.setIgnoreMouseEvents(true, { forward: true });
        } catch (error) {
          console.error("[Mouse Events] Error resetting during toggle:", error);
        }
      }
      return { success: true };
    } catch (error) {
      console.error("Error toggling window:", error);
      return { error: "Failed to toggle window" };
    }
  });

  ipcMain.handle("reset-queues", async () => {
    try {
      deps.clearQueues();
      return { success: true };
    } catch (error) {
      console.error("Error resetting queues:", error);
      return { error: "Failed to reset queues" };
    }
  });

  // Process screenshot handlers
  ipcMain.handle("trigger-process-screenshots", async () => {
    try {
      await deps.processingHelper?.processScreenshots();
      return { success: true };
    } catch (error) {
      console.error("Error processing screenshots:", error);
      return { error: "Failed to process screenshots" };
    }
  });

  // Reset handlers
  ipcMain.handle("trigger-reset", () => {
    try {
      deps.getGeminiLiveHelper()?.resetConversation();
      deps.processingHelper?.resetProcessing();

      const mainWindow = deps.getMainWindow();

      if (mainWindow && !mainWindow.isDestroyed()) {
        try {
          mainWindow.setIgnoreMouseEvents(false);
          mainWindow.setIgnoreMouseEvents(true, { forward: true });
        } catch (error) {
          console.error(
            "[Mouse Events] Error resetting during app reset:",
            error,
          );
        }

        // Send reset events in sequence
        mainWindow.webContents.send("reset-view");
        mainWindow.webContents.send("reset");
      }

      return { success: true };
    } catch (error) {
      console.error("Error triggering reset:", error);
      return { error: "Failed to trigger reset" };
    }
  });

  // Window movement handlers
  ipcMain.handle("trigger-move-left", () => {
    try {
      deps.moveWindowLeft();
      return { success: true };
    } catch (error) {
      console.error("Error moving window left:", error);
      return { error: "Failed to move window left" };
    }
  });

  ipcMain.handle("trigger-move-right", () => {
    try {
      deps.moveWindowRight();
      return { success: true };
    } catch (error) {
      console.error("Error moving window right:", error);
      return { error: "Failed to move window right" };
    }
  });

  ipcMain.handle("trigger-move-up", () => {
    try {
      deps.moveWindowUp();
      return { success: true };
    } catch (error) {
      console.error("Error moving window up:", error);
      return { error: "Failed to move window up" };
    }
  });

  ipcMain.handle("trigger-move-down", () => {
    try {
      deps.moveWindowDown();
      return { success: true };
    } catch (error) {
      console.error("Error moving window down:", error);
      return { error: "Failed to move window down" };
    }
  });

  ipcMain.handle("set-window-position", (_event, x: number, y: number) => {
    try {
      const mainWindow = deps.getMainWindow();
      if (mainWindow) {
        mainWindow.setPosition(Math.round(x), Math.round(y));
      }
      return { success: true };
    } catch (error) {
      console.error("Error setting window position:", error);
      return { error: "Failed to set window position" };
    }
  });

  // Smooth native-cursor window drag (works even if cursor leaves the small drag handle)
  let dragInterval: NodeJS.Timeout | null = null;
  let dragStartCursor: { x: number; y: number } | null = null;
  let dragStartWinPos: [number, number] | null = null;

  const stopActiveDrag = () => {
    if (dragInterval) {
      clearInterval(dragInterval);
      dragInterval = null;
    }
    dragStartCursor = null;
    dragStartWinPos = null;
    setDragActive(false);
  };

  ipcMain.handle("start-window-drag", () => {
    try {
      const mainWindow = deps.getMainWindow();
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { success: false, error: "Main window not available" };
      }
      stopActiveDrag();
      setDragActive(true);
      notifyIgnoreState(false);
      mainWindow.setIgnoreMouseEvents(false);
      dragStartCursor = screen.getCursorScreenPoint();
      dragStartWinPos = mainWindow.getPosition() as [number, number];

      dragInterval = setInterval(() => {
        if (
          !mainWindow ||
          mainWindow.isDestroyed() ||
          !dragStartCursor ||
          !dragStartWinPos
        ) {
          stopActiveDrag();
          return;
        }
        const cursor = screen.getCursorScreenPoint();
        const dx = cursor.x - dragStartCursor.x;
        const dy = cursor.y - dragStartCursor.y;
        mainWindow.setPosition(
          Math.round(dragStartWinPos[0] + dx),
          Math.round(dragStartWinPos[1] + dy),
        );
      }, 16);

      return { success: true };
    } catch (error) {
      console.error("Error starting window drag:", error);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle("stop-window-drag", () => {
    stopActiveDrag();
    return { success: true };
  });

  // Window interaction handlers
  ipcMain.handle(
    "report-hit-region",
    (
      _event,
      payload: { kind: "toolbar" | "panel"; rect: HitRect | null },
    ) => {
      if (payload?.kind === "toolbar" || payload?.kind === "panel") {
        updateHitRegion(payload.kind, payload.rect || null);
      }
      return { success: true };
    },
  );

  ipcMain.handle("set-settings-open", (_event, open: boolean) => {
    setSettingsOpen(Boolean(open));
  });

  ipcMain.handle("set-menu-pinned", (_event, pinned: boolean) => {
    setMenuPinned(Boolean(pinned));
    return { success: true };
  });

  ipcMain.handle("set-ignore-mouse-events", () => {
    const mainWindow = deps.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        // Always set to ignore with forward enabled
        notifyIgnoreState(true);
        mainWindow.setIgnoreMouseEvents(true, { forward: true });

        return { success: true };
      } catch (error) {
        console.error("[Mouse Events] Error setting ignore mode:", error);
        return { success: false, error: "Failed to set ignore mode" };
      }
    }
    return { success: false, error: "Main window not available" };
  });

  ipcMain.handle("set-interactive-mouse-events", () => {
    const mainWindow = deps.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        // Only disable ignore mode, no forward
        notifyIgnoreState(false);
        mainWindow.setIgnoreMouseEvents(false);

        return { success: true };
      } catch (error) {
        console.error("[Mouse Events] Error setting interactive mode:", error);
        return { success: false, error: "Failed to set interactive mode" };
      }
    }
    return { success: false, error: "Main window not available" };
  });

  // Add window creation handler to ensure mouse events are always ignored by default
  const setInitialMouseEvents = (window: Electron.BrowserWindow) => {
    try {
      window.setIgnoreMouseEvents(true, { forward: true });
      console.log("[Mouse Events] Initial state set to ignore with forward");
    } catch (error) {
      console.error("[Mouse Events] Error setting initial state:", error);
    }
  };

  // Add the initialization to the window creation
  const originalCreateWindow = deps.createWindow;
  deps.createWindow = async () => {
    const window = await originalCreateWindow();
    setInitialMouseEvents(window);
    return window;
  };

  // Ensure mouse events are ignored after window is ready
  const mainWindow = deps.getMainWindow();
  if (mainWindow) {
    mainWindow.on("ready-to-show", () => {
      setInitialMouseEvents(mainWindow);
    });
  }

  ipcMain.handle("get-window-opacity", () => {
    return { success: true, opacity: deps.getWindowOpacity() };
  });

  ipcMain.handle("set-window-opacity", (_event, value: number) => {
    const opacity = deps.setWindowOpacity(value);
    return { success: true, opacity };
  });

  ipcMain.handle("adjust-window-opacity", (_event, delta: number) => {
    const opacity = deps.adjustWindowOpacity(delta);
    return { success: true, opacity };
  });

  ipcMain.handle("list-ref-files", () => {
    const helper = deps.getFileReferenceHelper();
    return { success: true, files: helper ? helper.listFiles() : [] };
  });

  ipcMain.handle(
    "add-ref-files",
    async (_event, defaultKind?: "ref" | "cv" | "jd") => {
      const helper = deps.getFileReferenceHelper();
      if (!helper) {
        return {
          success: false,
          files: [],
          error: "FileReferenceHelper not initialized",
        };
      }
      return await helper.pickAndAddFiles(defaultKind);
    },
  );

  ipcMain.handle(
    "set-ref-file-kind",
    (_event, payload: { id: string; kind: "ref" | "cv" | "jd" }) => {
      const helper = deps.getFileReferenceHelper();
      if (!helper) return { success: false, files: [] };
      return helper.setFileKind(payload.id, payload.kind);
    },
  );

  ipcMain.handle("get-usage-stats", () => {
    return { success: true, stats: getUsageStats() };
  });

  ipcMain.handle("reset-usage-stats", () => {
    return { success: true, stats: resetUsageStats() };
  });

  // Notes & Recently Viewed handlers
  ipcMain.handle("notes-list", () => {
    const helper = deps.getNotesHelper();
    return { success: true, notes: helper ? helper.listNotes() : [] };
  });

  ipcMain.handle(
    "notes-save",
    (
      _event,
      payload: {
        id?: string;
        title: string;
        description: string;
        pinned?: boolean;
        keepAttachmentIds?: string[];
        newFilePaths?: string[];
      },
    ) => {
      const helper = deps.getNotesHelper();
      if (!helper) {
        return { success: false, notes: [], error: "NotesHelper not initialized" };
      }
      return helper.saveNote(payload);
    },
  );

  ipcMain.handle(
    "notes-toggle-pin",
    (_event, payload: { id: string; pinned?: boolean }) => {
      const helper = deps.getNotesHelper();
      if (!helper) return { success: false, notes: [] };
      return helper.togglePin(payload.id, payload.pinned);
    },
  );

  ipcMain.handle("notes-mark-viewed", (_event, id: string) => {
    const helper = deps.getNotesHelper();
    if (!helper) return { success: false, notes: [] };
    return helper.markViewed(id);
  });

  ipcMain.handle("notes-clear-recent", () => {
    const helper = deps.getNotesHelper();
    if (!helper) return { success: false, notes: [] };
    return helper.clearRecent();
  });

  ipcMain.handle("notes-delete", (_event, id: string) => {
    const helper = deps.getNotesHelper();
    if (!helper) return { success: false, notes: [] };
    return helper.deleteNote(id);
  });

  ipcMain.handle("notes-pick-files", async () => {
    const helper = deps.getNotesHelper();
    if (!helper) {
      return { success: false, files: [], error: "NotesHelper not initialized" };
    }
    return await helper.pickFiles();
  });

  ipcMain.handle(
    "notes-open-attachment",
    async (
      _event,
      payload: { noteId: string; attachmentId: string; reveal?: boolean },
    ) => {
      const helper = deps.getNotesHelper();
      if (!helper) {
        return { success: false, error: "NotesHelper not initialized" };
      }
      return await helper.openAttachment(
        payload.noteId,
        payload.attachmentId,
        Boolean(payload.reveal),
      );
    },
  );

  ipcMain.handle(
    "notes-preview-attachment",
    async (_event, payload: { noteId: string; attachmentId: string }) => {
      const helper = deps.getNotesHelper();
      if (!helper) {
        return { success: false, error: "NotesHelper not initialized" };
      }
      return await helper.previewAttachment(
        payload.noteId,
        payload.attachmentId,
      );
    },
  );

  ipcMain.handle("read-clipboard-text", () => {
    try {
      return { success: true, text: clipboard.readText() || "" };
    } catch (error) {
      return { success: false, text: "", error: String(error) };
    }
  });

  ipcMain.handle(
    "toggle-ref-file",
    async (_event, payload: { id: string; enabled?: boolean }) => {
      const helper = deps.getFileReferenceHelper();
      if (!helper) return { success: false, files: [] };
      const res = helper.toggleFile(payload.id, payload.enabled);
      const liveHelper = deps.getGeminiLiveHelper();
      if (liveHelper) {
        const toggled = res.files.find((f) => f.id === payload.id);
        if (toggled && !toggled.enabled) {
          liveHelper.removePinnedDocument(payload.id);
        } else if (toggled && toggled.enabled) {
          const pinned = await helper.getPinnedDocsForLive();
          const match = pinned.find((d) => d.id === payload.id);
          if (match) liveHelper.setPinnedDocument(match);
        }
      }
      return res;
    },
  );

  ipcMain.handle("remove-ref-file", async (_event, id: string) => {
    const helper = deps.getFileReferenceHelper();
    if (!helper) return { success: false, files: [] };
    deps.getGeminiLiveHelper()?.removePinnedDocument(id);
    const apiKey = (await getStoreValue("api-key")) || process.env.API_KEY;
    return await helper.removeFile(id, apiKey);
  });

  ipcMain.handle("send-ref-file-to-live", async (_event, id: string) => {
    const helper = deps.getFileReferenceHelper();
    const liveHelper = deps.getGeminiLiveHelper();
    if (!helper || !liveHelper) {
      return { success: false, error: "Helpers not initialized" };
    }
    const built = await helper.getLivePartsForFile(id);
    if (!built.success || !built.parts || !built.name) {
      return { success: false, error: built.error || "Could not read file" };
    }
    const sent = await liveHelper.sendReferencePartsOnce(
      built.parts,
      id,
    );
    if (sent.success) helper.markSentToLive(id);
    return {
      ...sent,
      note: built.note,
      files: helper.listFiles(),
    };
  });

  ipcMain.handle("get-shortcuts", () => {
    const helper = deps.getShortcutsHelper();
    return {
      success: Boolean(helper),
      bindings: helper ? helper.getBindings() : null,
    };
  });

  ipcMain.handle("set-shortcut-capture-mode", (_event, active: boolean) => {
    deps.getShortcutsHelper()?.setCaptureMode(Boolean(active));
    return { success: true };
  });

  ipcMain.handle("set-shortcuts", async (_event, nextBindings: Record<string, string>) => {
    const helper = deps.getShortcutsHelper();
    if (!helper) return { success: false, error: "Shortcuts helper not initialized" };
    const result = helper.applyBindings(nextBindings as any);
    if (!result.success) return result;
    await setStoreValue("custom-shortcuts", result.bindings);
    const mainWindow = deps.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("shortcuts-updated", result.bindings);
    }
    logToFile("[Shortcuts] Updated custom hotkeys");
    return result;
  });

  ipcMain.handle("reset-shortcuts", async () => {
    const helper = deps.getShortcutsHelper();
    if (!helper) return { success: false, error: "Shortcuts helper not initialized" };
    const result = helper.resetBindings();
    if (!result.success) return result;
    await setStoreValue("custom-shortcuts", result.bindings);
    const mainWindow = deps.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("shortcuts-updated", result.bindings);
    }
    logToFile("[Shortcuts] Reset hotkeys to defaults");
    return result;
  });

  ipcMain.handle("get-api-pin-status", async () => {
    const status = await deps.getPinManager().getStatus();
    return { success: true, status };
  });

  ipcMain.handle("set-api-pin", async (_event, pin: string) => {
    return await deps.getPinManager().setInitialPin(pin);
  });

  ipcMain.handle("verify-api-pin", async (_event, pin: string) => {
    return await deps.getPinManager().verifyPin(pin);
  });

  ipcMain.handle(
    "change-api-pin",
    async (_event, payload: { currentPin: string; newPin: string }) => {
      return await deps
        .getPinManager()
        .changePin(payload?.currentPin || "", payload?.newPin || "");
    },
  );

  ipcMain.handle("remove-api-pin", async (_event, currentPin: string) => {
    return await deps.getPinManager().removePin(currentPin || "");
  });

  ipcMain.handle("lock-api-pin", async () => {
    deps.getPinManager().lock();
    const status = await deps.getPinManager().getStatus();
    return { success: true, status };
  });

  // Quit application handler
  ipcMain.handle("quit-application", async () => {
    try {
      console.log("Quit application requested via IPC");
      deps.quitApplication();
      return { success: true };
    } catch (error) {
      console.error("Error quitting application:", error);
      return { success: false, error: "Failed to quit application" };
    }
  });

  // Screen capture protection status
  ipcMain.handle("get-screen-protection-status", () => {
    try {
      // Access the screen capture helper through deps or main state
      const mainWindow = deps.getMainWindow();
      if (!mainWindow) {
        return {
          success: false,
          error: "No main window available",
          isActive: false,
        };
      }

      // Since we don't have direct access to screenCaptureHelper in deps,
      // we'll check if the platform supports it and assume it's active if we got this far
      const supported = process.platform === "darwin";
      const isActive = supported; // If we got this far on macOS, protection should be active

      return {
        success: true,
        isActive,
        platform: process.platform,
        supported,
      };
    } catch (error) {
      console.error("Error getting screen protection status:", error);
      return { success: false, error: String(error), isActive: false };
    }
  });

  // Logging handler
  ipcMain.handle("log-to-file", async (_event, message: string) => {
    try {
      logToFile(`[RENDERER] ${message}`);
      return { success: true };
    } catch (error) {
      console.error("Error logging to file:", error);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle("get-app-logs", () => {
    return { success: true, logs: getAppLogs() };
  });

  ipcMain.handle("get-permission-status", () => {
    if (process.platform !== "darwin") {
      return {
        success: true,
        mic: "granted",
        screen: "granted",
        platform: process.platform,
      };
    }
    try {
      const mic = systemPreferences.getMediaAccessStatus("microphone");
      const scr = systemPreferences.getMediaAccessStatus("screen");
      return {
        success: true,
        mic,
        screen: scr,
        platform: process.platform,
      };
    } catch (error) {
      return {
        success: false,
        mic: "unknown",
        screen: "unknown",
        error: String(error),
      };
    }
  });

  ipcMain.handle("open-privacy-settings", async (_event, pane: string) => {
    if (process.platform !== "darwin") return { success: false };
    const urls: Record<string, string> = {
      microphone:
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
      screen:
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      audio:
        "x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture",
    };
    const url = urls[pane] || urls.audio;
    try {
      await shell.openExternal(url);
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle("clear-app-logs", () => {
    clearAppLogs();
    return { success: true };
  });

  // Read log file handler
  ipcMain.handle("read-logs", async () => {
    try {
      const fs = await import("fs/promises");
      const path = await import("path");
      const LOG_FILE = path.default.join(
        process.env.HOME || "/tmp",
        "Library/Logs/Cass.log",
      );

      try {
        const content = await fs.readFile(LOG_FILE, "utf-8");
        return { success: true, logs: content };
      } catch (error) {
        return { success: true, logs: "No log file found yet" };
      }
    } catch (error) {
      console.error("Error reading logs:", error);
      return { success: false, error: String(error), logs: "" };
    }
  });

  // Get log file path handler
  ipcMain.handle("get-log-file-path", async () => {
    try {
      const path = await import("path");
      const LOG_FILE = path.default.join(
        process.env.HOME || "/tmp",
        "Library/Logs/Cass.log",
      );
      return { success: true, path: LOG_FILE };
    } catch (error) {
      console.error("Error getting log path:", error);
      return { success: false, error: String(error) };
    }
  });
}
