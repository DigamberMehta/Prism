import { app, globalShortcut } from "electron";

import { IShortcutsHelperDeps } from "./main";
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_META,
  ShortcutAction,
  ShortcutMap,
  normalizeAccelerator,
} from "./hotkeys";

const GLOBAL_ACTIONS: ShortcutAction[] = [
  "toggleWindow",
  "toggleLiveAudio",
  "toggleScreenWatch",
  "opacityUp",
  "opacityDown",
  "toggleLogs",
];

const WINDOW_ACTIONS: ShortcutAction[] = [
  "screenshot",
  "reset",
  "audioOnly",
  "moveLeft",
  "moveRight",
  "moveUp",
  "moveDown",
  "quit",
];

export class ShortcutsHelper {
  private deps: IShortcutsHelperDeps;
  private handlers: Record<ShortcutAction, () => void>;
  private bindings: ShortcutMap = { ...DEFAULT_SHORTCUTS };
  private registeredKeys = new Set<string>();
  private paused = false;
  private quitHookInstalled = false;

  constructor(deps: IShortcutsHelperDeps) {
    this.deps = deps;

    this.handlers = {
      screenshot: async () => {
        try {
          const liveHelper = this.deps.getGeminiLiveHelper();
          if (liveHelper?.getStatus().isLiveAudioActive) {
            console.log("Snapshot shortcut pressed (Live active) — sending compressed JPEG snapshot...");
            const res = await liveHelper.sendSnapshot();
            if (!res.success) {
              console.error("Live snapshot failed:", res.error);
            }
            return res.success;
          }

          const audioHelper = this.deps.getAudioHelper();
          if (audioHelper?.getRecordingStatus().isRecording) {
            await this.deps.stopRecording();
            const win = this.deps.getMainWindow();
            if (win && !win.isDestroyed()) {
              win.webContents.send("recording-stopped");
            }
          }
          await this.deps.takeScreenshot();
          await this.deps.processingHelper?.processScreenshots();
          return true;
        } catch (error) {
          console.error("Error processing screenshot:", error);
          return false;
        }
      },
      reset: () => {
        try {
          this.deps.getGeminiLiveHelper()?.resetConversation();
          this.deps.processingHelper?.resetProcessing();
          return true;
        } catch (error) {
          console.error("Error resetting:", error);
          return false;
        }
      },
      moveLeft: () => {
        try {
          this.deps.moveWindowLeft();
          return true;
        } catch (error) {
          console.error("Error moving window left:", error);
          return false;
        }
      },
      moveRight: () => {
        try {
          this.deps.moveWindowRight();
          return true;
        } catch (error) {
          console.error("Error moving window right:", error);
          return false;
        }
      },
      moveDown: () => {
        try {
          this.deps.moveWindowDown();
          return true;
        } catch (error) {
          console.error("Error moving window down:", error);
          return false;
        }
      },
      moveUp: () => {
        try {
          this.deps.moveWindowUp();
          return true;
        } catch (error) {
          console.error("Error moving window up:", error);
          return false;
        }
      },
      quit: () => {
        try {
          this.deps.quitApplication();
          return true;
        } catch (error) {
          console.error("Error quitting application:", error);
          return false;
        }
      },
      audioOnly: async () => {
        try {
          const audioHelper = this.deps.getAudioHelper();
          if (audioHelper?.getRecordingStatus().isRecording) {
            await this.deps.stopRecording();
            const win = this.deps.getMainWindow();
            if (win && !win.isDestroyed()) {
              win.webContents.send("recording-stopped");
            }
          }
          await this.deps.processingHelper?.processAudioOnly();
          return true;
        } catch (error) {
          console.error("Error processing audio only:", error);
          return false;
        }
      },
      toggleWindow: () => {
        try {
          const wasVisible = this.deps.isWindowUsable();
          this.deps.toggleMainWindow();
          if (wasVisible) {
            this.unregisterActions(WINDOW_ACTIONS);
          } else if (!this.paused) {
            this.registerActions(WINDOW_ACTIONS);
          }
          return true;
        } catch (error) {
          console.error("Error handling toggle shortcut:", error);
          return false;
        }
      },
      toggleLiveAudio: async () => {
        try {
          const liveHelper = this.deps.getGeminiLiveHelper();
          if (liveHelper) {
            await liveHelper.toggleLiveAudio();
          }
          return true;
        } catch (error) {
          console.error("Error toggling Gemini Live audio:", error);
          return false;
        }
      },
      toggleScreenWatch: async () => {
        try {
          const liveHelper = this.deps.getGeminiLiveHelper();
          if (liveHelper) {
            await liveHelper.toggleScreenWatch();
          }
          return true;
        } catch (error) {
          console.error("Error toggling live screen watch:", error);
          return false;
        }
      },
      opacityUp: () => {
        try {
          this.deps.adjustWindowOpacity(0.1);
          return true;
        } catch (error) {
          console.error("Error increasing opacity:", error);
          return false;
        }
      },
      opacityDown: () => {
        try {
          this.deps.adjustWindowOpacity(-0.1);
          return true;
        } catch (error) {
          console.error("Error decreasing opacity:", error);
          return false;
        }
      },
      toggleLogs: () => {
        try {
          const win = this.deps.getMainWindow();
          if (win && !win.isDestroyed()) {
            win.webContents.send("toggle-logs");
          }
          return true;
        } catch (error) {
          console.error("Error handling log toggle shortcut:", error);
          return false;
        }
      },
    };
  }

  public getBindings(): ShortcutMap {
    return { ...this.bindings };
  }

  private sanitizeMap(raw?: Partial<ShortcutMap>): ShortcutMap {
    const merged: ShortcutMap = { ...DEFAULT_SHORTCUTS };
    if (!raw || typeof raw !== "object") return merged;
    for (const meta of SHORTCUT_META) {
      const val = raw[meta.action];
      if (typeof val === "string" && val.trim()) {
        merged[meta.action] = normalizeAccelerator(val);
      }
    }
    return merged;
  }

  private findDuplicate(map: ShortcutMap): string | null {
    const seen = new Map<string, string>();
    for (const meta of SHORTCUT_META) {
      const key = normalizeAccelerator(map[meta.action]).toLowerCase();
      if (!key) return `${meta.label} cannot be empty.`;
      const existing = seen.get(key);
      if (existing) {
        return `Duplicate hotkey "${map[meta.action]}" used for both "${existing}" and "${meta.label}".`;
      }
      seen.set(key, meta.label);
    }
    return null;
  }

  private unregisterActions(actions: ShortcutAction[]): void {
    for (const action of actions) {
      const key = this.bindings[action];
      if (!key) continue;
      if (this.registeredKeys.has(key)) {
        try {
          globalShortcut.unregister(key);
        } catch {
          // ignore
        }
        this.registeredKeys.delete(key);
      }
    }
  }

  private unregisterAllManaged(): void {
    for (const key of Array.from(this.registeredKeys)) {
      try {
        globalShortcut.unregister(key);
      } catch {
        // ignore
      }
    }
    this.registeredKeys.clear();
  }

  private registerActions(actions: ShortcutAction[]): string[] {
    const failed: string[] = [];
    for (const action of actions) {
      const key = this.bindings[action];
      if (!key) continue;
      try {
        const ok = globalShortcut.register(key, () => {
          try {
            this.handlers[action]();
          } catch (error) {
            console.error(`Error handling shortcut ${action} (${key}):`, error);
          }
        });
        if (ok) {
          this.registeredKeys.add(key);
        } else {
          failed.push(`${action}:${key}`);
        }
      } catch {
        failed.push(`${action}:${key}`);
      }
    }
    return failed;
  }

  public registerGlobalShortcuts(saved?: Partial<ShortcutMap>): string[] {
    if (saved) {
      const candidate = this.sanitizeMap(saved);
      if (!this.findDuplicate(candidate)) {
        this.bindings = candidate;
      }
    }
    this.unregisterAllManaged();
    const failed = this.registerActions(GLOBAL_ACTIONS);
    if (this.deps.isWindowUsable() && !this.paused) {
      failed.push(...this.registerActions(WINDOW_ACTIONS));
    }
    if (!this.quitHookInstalled) {
      this.quitHookInstalled = true;
      app.on("will-quit", () => {
        globalShortcut.unregisterAll();
      });
    }
    return failed;
  }

  public setCaptureMode(active: boolean): void {
    if (active === this.paused) return;
    this.paused = active;
    if (active) {
      this.unregisterAllManaged();
    } else {
      this.registerActions(GLOBAL_ACTIONS);
      if (this.deps.isWindowUsable()) {
        this.registerActions(WINDOW_ACTIONS);
      }
    }
  }

  public applyBindings(nextRaw: Partial<ShortcutMap>): {
    success: boolean;
    bindings: ShortcutMap;
    error?: string;
    failed?: string[];
  } {
    const candidate = this.sanitizeMap(nextRaw);
    const dupError = this.findDuplicate(candidate);
    if (dupError) {
      return { success: false, bindings: this.getBindings(), error: dupError };
    }

    const previous = { ...this.bindings };
    this.unregisterAllManaged();
    this.bindings = candidate;

    const failed: string[] = [];
    if (!this.paused) {
      failed.push(...this.registerActions(GLOBAL_ACTIONS));
      if (this.deps.isWindowUsable()) {
        failed.push(...this.registerActions(WINDOW_ACTIONS));
      }
    }

    if (failed.length > 0) {
      // Roll back to previous bindings if macOS rejected one or more accelerators
      this.unregisterAllManaged();
      this.bindings = previous;
      if (!this.paused) {
        this.registerActions(GLOBAL_ACTIONS);
        if (this.deps.isWindowUsable()) {
          this.registerActions(WINDOW_ACTIONS);
        }
      }
      return {
        success: false,
        bindings: this.getBindings(),
        failed,
        error: `Could not register shortcut(s): ${failed.map((f) => f.split(":")[1]).join(", ")}. Another app or macOS may reserve it.`,
      };
    }

    return { success: true, bindings: this.getBindings() };
  }

  public resetBindings(): { success: boolean; bindings: ShortcutMap; error?: string } {
    return this.applyBindings(DEFAULT_SHORTCUTS);
  }
}
