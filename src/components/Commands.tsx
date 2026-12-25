import { BackslashIcon, EnterIcon, MicrophoneIcon } from "./Icons";
import { useEffect, useRef, useState } from "react";

import { COMMAND_KEY } from "../utils/platform";
import {
  Settings,
  GripVertical,
  Radio,
  Eye,
  ScrollText,
  MousePointerClick,
  Paperclip,
  Plus,
  X,
  MessageSquare,
  StickyNote,
} from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import Tooltip from "./shared/Tooltip";
import QuickSelect from "./shared/QuickSelect";

import { AI_MODEL_QUICK_OPTIONS, LIVE_MODEL_QUICK_OPTIONS, CustomModels, emptyModels, modeDescription, modelOptions } from "./shared/models";
import { DEFAULT_SHORTCUTS, ShortcutMap, formatAccelerator } from "./shared/hotkeys";

const THINKING_QUICK_OPTIONS = [
  { value: "minimal", label: "minimal", hint: "Helium / 4 Live" },
  { value: "low", label: "low", hint: "Fast" },
  { value: "medium", label: "medium", hint: "Balanced" },
  { value: "high", label: "high", hint: "Thorough" },
  { value: "xhigh", label: "xhigh", hint: "Carbon/Neon/H2" },
];

const ROLE_QUICK_OPTIONS = [
  { value: "Full Stack", label: "Full Stack", hint: "FE + BE + DB + DSA" },
  { value: "Backend", label: "Backend", hint: "APIs, DB, Scale" },
  { value: "Frontend", label: "Frontend", hint: "React, JS, UI" },
  { value: "DSA / SDE", label: "DSA / SDE", hint: "Algorithms & Coding" },
  { value: "System Design", label: "Sys Design", hint: "Architecture" },
  { value: "Data / SQL", label: "Data / SQL", hint: "Queries & Modeling" },
  { value: "General", label: "General", hint: "Adaptive" },
];

const LANG_QUICK_OPTIONS = [
  { value: "Java", label: "Java" },
  { value: "Python", label: "Python" },
  { value: "JavaScript", label: "JS" },
  { value: "TypeScript", label: "TS" },
  { value: "C++", label: "C++" },
  { value: "Go", label: "Go" },
  { value: "SQL", label: "SQL" },
];

const VAD_QUICK_OPTIONS = [
  { value: "calm", label: "Calm", hint: "1.8s pause" },
  { value: "patient", label: "Patient", hint: "2.4s pause" },
  { value: "normal", label: "Fast", hint: "1.3s pause" },
];

interface CommandsProps {
  onTooltipVisibilityChange: (visible: boolean, height: number) => void;
  view: "initial" | "response" | "followup";
  isLoading?: boolean;
  onToggleLogs?: () => void;
  onToggleNotes?: () => void;
  onToggleResponse?: () => void;
  isResponseOpen?: boolean;
  isNotesOpen?: boolean;
  unreadErrors?: number;
  isLogsOpen?: boolean;
  clickThrough?: boolean;
  onToggleClickThrough?: () => void;
}

export default function Commands({
  onTooltipVisibilityChange,
  view,
  isLoading = false,
  onToggleLogs,
  onToggleNotes,
  onToggleResponse,
  isResponseOpen = false,
  isNotesOpen = false,
  unreadErrors = 0,
  isLogsOpen = false,
  clickThrough = false,
  onToggleClickThrough,
}: CommandsProps) {
  const isInitialView = view === "initial";
  const showAskFollowUp = !isInitialView && !isLoading;
  const [isRecording, setIsRecording] = useState(false);
  const [recordingStartTime, setRecordingStartTime] = useState<number | null>(
    null,
  );
  const [recordingElapsedTime, setRecordingElapsedTime] = useState(0);
  const isDraggingRef = useRef(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const openMenuRef = useRef<string | null>(null);
  openMenuRef.current = openMenu;
  const filesWrapRef = useRef<HTMLDivElement>(null);
  const toolbarOuterRef = useRef<HTMLDivElement>(null);
  const settingsOpenRef = useRef(false);

  // Report exact toolbar bounds to main process so cursor hit-testing works even
  // when floating above a focused background text area (where macOS I-beam drops hover).
  useEffect(() => {
    const api = window.electronAPI as any;
    if (!api?.reportHitRegion) return;
    const report = () => {
      const el = toolbarOuterRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      api.reportHitRegion({
        kind: "toolbar",
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      });
    };
    report();
    const ro = new ResizeObserver(report);
    if (toolbarOuterRef.current) ro.observe(toolbarOuterRef.current);
    window.addEventListener("resize", report);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", report);
    };
  }, []);

  useEffect(() => {
    (window.electronAPI as any).setMenuPinned?.(
      Boolean(openMenu) || settingsOpenRef.current,
    );
  }, [openMenu]);
  const [opacity, setOpacity] = useState(1.0);
  const [hotkeys, setHotkeys] = useState<ShortcutMap>(DEFAULT_SHORTCUTS);

  useEffect(() => {
    const api = window.electronAPI as any;
    api.getShortcuts?.().then((res: any) => {
      if (res?.success && res.bindings) {
        setHotkeys({ ...DEFAULT_SHORTCUTS, ...res.bindings });
      }
    });
    const cleanup = api.onShortcutsUpdated?.((bindings: any) => {
      if (bindings) setHotkeys({ ...DEFAULT_SHORTCUTS, ...bindings });
    });
    return () => {
      cleanup?.();
    };
  }, []);
  const [refFiles, setRefFiles] = useState<
    Array<{
      id: string;
      name: string;
      kind?: "ref" | "cv" | "jd";
      mimeType: string;
      size: number;
      originalSize?: number;
      compressed?: boolean;
      enabled: boolean;
      fileUri?: string;
      lastSentToLiveAt?: number;
    }>
  >([]);
  const [usageStats, setUsageStats] = useState<{
    inputTokens?: number;
    outputTokens?: number;
    totalTokens: number;
    estimatedUsd: number;
    estimatedInr: number;
    requests: number;
    directAudio?: {
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      estimatedUsd: number;
      estimatedInr: number;
      requests: number;
    };
  }>({ totalTokens: 0, estimatedUsd: 0, estimatedInr: 0, requests: 0 });
  const [fileNotice, setFileNotice] = useState<string | null>(null);

  const refreshRefFiles = async () => {
    try {
      const api = window.electronAPI as any;
      const res = await api.listRefFiles?.();
      if (res?.success && Array.isArray(res.files)) setRefFiles(res.files);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    refreshRefFiles();
  }, []);

  const getFileKind = (f: { name: string; kind?: "ref" | "cv" | "jd" }): "ref" | "cv" | "jd" => {
    if (f.kind) return f.kind;
    const lower = f.name.toLowerCase();
    if (/\b(jd|job[-_ ]?desc|job[-_ ]?description|role[-_ ]?spec)\b/.test(lower)) return "jd";
    if (/\b(cv|resume|curriculum)\b/.test(lower)) return "cv";
    return "ref";
  };

  const cvFiles = refFiles.filter((f) => getFileKind(f) === "cv");
  const jdFiles = refFiles.filter((f) => getFileKind(f) === "jd");
  const otherRefFiles = refFiles.filter((f) => getFileKind(f) === "ref");
  const enabledRefCount = refFiles.filter((f) => f.enabled).length;

  const handleToggleRefFile = async (id: string, enabled?: boolean) => {
    const api = window.electronAPI as any;
    const res = await api.toggleRefFile?.(
      typeof enabled === "boolean" ? { id, enabled } : { id },
    );
    if (res?.success && Array.isArray(res.files)) {
      setRefFiles(res.files);
    }
  };

  const handleToggleKind = async (kind: "cv" | "jd" | "ref") => {
    const group = refFiles.filter((f) => getFileKind(f) === kind);
    if (group.length === 0) return;
    const anyOn = group.some((f) => f.enabled);
    const targetEnabled = !anyOn;
    const api = window.electronAPI as any;
    let latest = refFiles;
    for (const f of group) {
      if (f.enabled === targetEnabled) continue;
      const res = await api.toggleRefFile?.({ id: f.id, enabled: targetEnabled });
      if (res?.success && Array.isArray(res.files)) {
        latest = res.files;
      }
    }
    setRefFiles(latest);
  };

  useEffect(() => {
    if (openMenu !== "files") return;
    const onDown = (e: MouseEvent) => {
      if (
        filesWrapRef.current &&
        !filesWrapRef.current.contains(e.target as Node)
      ) {
        setOpenMenu(null);
        onTooltipVisibilityChange(false, 0);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenMenu(null);
        onTooltipVisibilityChange(false, 0);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [openMenu, onTooltipVisibilityChange]);
  const [quickConfig, setQuickConfig] = useState<{
    customModels: CustomModels;
    apiKey: string;
    model: string;
    liveModel: string;
    liveAudioMode: "system" | "mixed";
    thinkingLevel: string;
    interviewRole: string;
    codingLanguage: string;
    vadMode: "normal" | "calm" | "patient";
    maxOutputTokens: number;
    silenceThreshold: number;
  }>({
    customModels: emptyModels,
    apiKey: "",
    model: "gemini-3.5-flash-lite",
    liveModel: "gemini-3.5-flash-lite",
    liveAudioMode: "system",
    thinkingLevel: "medium",
    interviewRole: "Full Stack",
    codingLanguage: "Java",
    vadMode: "calm",
    maxOutputTokens: 1500,
    silenceThreshold: 0.008,
  });

  useEffect(() => {
    const api = window.electronAPI as any;
    const loadCfg = async () => {
      try {
        const res = await api.getApiConfig?.();
        if (res) {
          setQuickConfig({
            customModels: res.customModels || emptyModels,
            apiKey: res.apiKey || "",
            model: res.model || "gemini-3.5-flash-lite",
            liveModel: res.liveModel || "gemini-3.5-flash-lite",
            liveAudioMode: res.liveAudioMode || "system",
            thinkingLevel: res.thinkingLevel || "medium",
            interviewRole: res.interviewRole || "Full Stack",
            codingLanguage: res.codingLanguage || "Java",
            vadMode: res.vadMode || "calm",
            maxOutputTokens:
              typeof res.maxOutputTokens === "number" ? res.maxOutputTokens : 1500,
            silenceThreshold:
              typeof res.silenceThreshold === "number" ? res.silenceThreshold : 0.008,
          });
        }
      } catch {
        // ignore
      }
    };
    loadCfg();
    const cleanup = api.onApiKeyUpdated?.(loadCfg);
    api.getUsageStats?.().then((res: any) => {
      if (res?.success && res.stats) setUsageStats(res.stats);
    });
    const cleanupUsage = api.onUsageUpdated?.((stats: any) => {
      if (stats) setUsageStats(stats);
    });
    return () => {
      cleanup?.();
      cleanupUsage?.();
    };
  }, []);

  const updateQuickConfig = async (
    patch: Partial<{
      model: string;
      liveModel: string;
      liveAudioMode: "system" | "mixed";
      thinkingLevel: string;
      interviewRole: string;
      codingLanguage: string;
      vadMode: "normal" | "calm" | "patient";
      maxOutputTokens: number;
      silenceThreshold: number;
    }>,
  ) => {
    const next = { ...quickConfig, ...patch };
    setQuickConfig(next);
    if (!next.apiKey.trim()) return;
    try {
      await (window.electronAPI as any).setApiConfig({
        apiKey: next.apiKey.trim(),
        model: next.model,
        liveModel: next.liveModel,
        liveAudioMode: next.liveAudioMode,
        thinkingLevel: next.thinkingLevel,
        interviewRole: next.interviewRole,
        codingLanguage: next.codingLanguage,
        vadMode: next.vadMode,
        maxOutputTokens: next.maxOutputTokens,
        silenceThreshold: next.silenceThreshold,
      });
    } catch {
      // ignore
    }
  };
  const [liveStatus, setLiveStatus] = useState<{
    isLiveAudioActive: boolean;
    isScreenWatchActive: boolean;
    isConnected: boolean;
    lastSnapshotKB?: number;
    lastError?: string | null;
    micActive?: boolean;
    sysActive?: boolean;
    micPeak?: number;
    sysPeak?: number;
    micNonZero?: number;
    sysNonZero?: number;
  }>({
    isLiveAudioActive: false,
    isScreenWatchActive: false,
    isConnected: false,
  });
  const [perms, setPerms] = useState<{ mic: string; screen: string }>({
    mic: "unknown",
    screen: "unknown",
  });

  useEffect(() => {
    const api = window.electronAPI as any;
    api.getPermissionStatus?.().then((p: any) => {
      if (p) setPerms({ mic: p.mic || "unknown", screen: p.screen || "unknown" });
    });
    if (!api?.getLiveStatus || !api?.onLiveStatusChanged) return;
    api.getLiveStatus().then((status: any) => {
      if (status) setLiveStatus(status);
    });
    const cleanupLive = api.onLiveStatusChanged?.((status: any) => {
      if (status) setLiveStatus(status);
    });
    api.getWindowOpacity?.().then((res: any) => {
      if (res?.success && typeof res.opacity === "number") {
        setOpacity(res.opacity);
      }
    });
    const cleanupOpacity = api.onOpacityChanged?.((val: number) => {
      setOpacity(val);
    });
    return () => {
      cleanupLive?.();
      cleanupOpacity?.();
    };
  }, []);

  const statusCheckControl = useRef({
    skipStatusChecks: false,
    lastUserInteraction: 0,
    recordingInitiatedAt: 0,
  });

  const MAX_RECORDING_TIME = (59 * 60 + 59) * 1000;
  const DEBUG_LOGGING = false; // Keep logs clean for API calls and real errors

  const debugLog = async (message: string, data?: any) => {
    if (DEBUG_LOGGING) {
      const logMessage = data
        ? `[MicDebug] ${message} ${JSON.stringify(data)}`
        : `[MicDebug] ${message}`;
      console.log(logMessage);
      // Also log to file
      try {
        await window.electronAPI.log(logMessage);
      } catch (error) {
        console.error("Failed to log to file:", error);
      }
    }
  };

  const formatElapsedTime = (timeMs: number) => {
    const totalSeconds = Math.floor(timeMs / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (hours > 0) {
      return `${hours}:${minutes.toString().padStart(2, "0")}:${seconds
        .toString()
        .padStart(2, "0")}`;
    }
    return `${minutes}:${seconds.toString().padStart(2, "0")}`;
  };

  useEffect(() => {
    let consecutiveStoppedChecks = 0;
    const REQUIRED_STOPPED_CHECKS = 2;

    const checkRecordingStatus = async () => {
      try {
        const timeSinceLastInteraction =
          Date.now() - statusCheckControl.current.lastUserInteraction;
        const timeSinceRecordingInitiated =
          Date.now() - statusCheckControl.current.recordingInitiatedAt;

        debugLog("checkRecordingStatus called", {
          isRecording,
          timeSinceLastInteraction,
          timeSinceRecordingInitiated,
          skipStatusChecks: statusCheckControl.current.skipStatusChecks,
          recordingInitiatedAt: statusCheckControl.current.recordingInitiatedAt,
        });

        // Skip status checks during the initialization window (5 seconds after recording started)
        if (statusCheckControl.current.skipStatusChecks) {
          debugLog("SKIPPING: skipStatusChecks flag is true");
          return;
        }
        if (
          isRecording &&
          timeSinceRecordingInitiated < 5000 &&
          timeSinceRecordingInitiated > 0
        ) {
          debugLog("SKIPPING: In initialization window (< 5s after start)");
          return; // Still in initialization phase, don't revert UI
        }
        if (timeSinceLastInteraction < 2000) {
          debugLog("SKIPPING: User interaction too recent (< 2s)");
          return;
        }

        debugLog("Making API call to getAudioRecordingStatus");
        const result = await window.electronAPI.getAudioRecordingStatus();

        debugLog("API response received", {
          success: result.success,
          isRecording: result.isRecording,
          uiIsRecording: isRecording,
        });

        if (result.success) {
          const wasRecording = isRecording;

          if (!result.isRecording && wasRecording) {
            consecutiveStoppedChecks++;
            debugLog("Backend says not recording (UI still is)", {
              consecutiveStoppedChecks,
              requiredChecks: REQUIRED_STOPPED_CHECKS,
            });

            if (consecutiveStoppedChecks >= REQUIRED_STOPPED_CHECKS) {
              debugLog("Reverting UI: Backend reports stopped");
              setIsRecording(false);
              setRecordingStartTime(null);
              setRecordingElapsedTime(0);
              statusCheckControl.current.recordingInitiatedAt = 0;
              consecutiveStoppedChecks = 0;
            }
          } else if (result.isRecording) {
            consecutiveStoppedChecks = 0;
            if (!wasRecording) {
              const timeSinceLastInteraction =
                Date.now() - statusCheckControl.current.lastUserInteraction;
              if (timeSinceLastInteraction > 5000) {
                debugLog("Backend detected recording active, syncing UI");
                setIsRecording(true);
                if (!recordingStartTime) {
                  const currentTime = Date.now();
                  setRecordingStartTime(currentTime);
                  setRecordingElapsedTime(0);
                }
              }
            } else {
              debugLog("Backend confirms recording active");
            }
          }
        }
      } catch (error) {
        console.error("Error checking recording status:", error);
        debugLog("ERROR in checkRecordingStatus", error);
      }
    };

    const markUserInteraction = () => {
      statusCheckControl.current.lastUserInteraction = Date.now();
    };

    checkRecordingStatus();
    const interval = setInterval(checkRecordingStatus, 500);

    // When recording is stopped by keyboard shortcut (Cmd+Enter), reset UI immediately
    const cleanupRecordingStopped = window.electronAPI.onRecordingStopped(
      () => {
        debugLog("onRecordingStopped event received - resetting UI");
        setIsRecording(false);
        setRecordingStartTime(null);
        setRecordingElapsedTime(0);
        statusCheckControl.current.skipStatusChecks = false;
        statusCheckControl.current.recordingInitiatedAt = 0;
      },
    );

    return () => {
      clearInterval(interval);
      cleanupRecordingStopped();
    };
  }, [isRecording, recordingStartTime]);

  useEffect(() => {
    if (isRecording && recordingStartTime) {
      const updateElapsedTime = () => {
        const elapsed = Date.now() - recordingStartTime;
        setRecordingElapsedTime(elapsed);

        if (elapsed >= MAX_RECORDING_TIME) {
          handleStopRecording();
        }
      };

      updateElapsedTime();
      const interval = setInterval(updateElapsedTime, 100);
      return () => clearInterval(interval);
    }
  }, [isRecording, recordingStartTime]);

  const handleStopRecording = async () => {
    try {
      const result = await window.electronAPI.stopAudioRecording();
      if (result.success) {
      } else {
        console.error("Failed to stop recording:", result.error);
        setIsRecording(true);
        const estimatedStartTime = Date.now() - recordingElapsedTime;
        setRecordingStartTime(estimatedStartTime);
      }
    } catch (error) {
      console.error("Error stopping audio recording:", error);
      // On error, revert UI state
      setIsRecording(true);
      const estimatedStartTime = Date.now() - recordingElapsedTime;
      setRecordingStartTime(estimatedStartTime);
    }
  };
  const handleMicrophoneClick = async (e: React.MouseEvent) => {
    debugLog("=== MIC BUTTON CLICKED ===");
    e.preventDefault();
    e.stopPropagation();

    debugLog("Initial state", {
      isRecording,
      recordingStartTime,
      recordingElapsedTime,
    });

    statusCheckControl.current.skipStatusChecks = true;
    statusCheckControl.current.lastUserInteraction = Date.now();

    try {
      if (isRecording) {
        debugLog("Currently recording - stopping");
        setIsRecording(false);
        setRecordingStartTime(null);
        setRecordingElapsedTime(0);
        statusCheckControl.current.recordingInitiatedAt = 0;
        await handleStopRecording();
        debugLog("Recording stopped");
      } else {
        const startTime = Date.now();
        debugLog("Not recording - starting", { startTime });

        setIsRecording(true);
        setRecordingStartTime(startTime);
        setRecordingElapsedTime(0);
        statusCheckControl.current.recordingInitiatedAt = startTime;

        debugLog("Calling startAudioRecording API");
        const result = await window.electronAPI.startAudioRecording();

        debugLog("startAudioRecording response", {
          success: result.success,
          error: result.error,
        });

        if (!result.success) {
          debugLog("START FAILED - reverting UI state");
          setIsRecording(false);
          setRecordingStartTime(null);
          setRecordingElapsedTime(0);
          statusCheckControl.current.recordingInitiatedAt = 0;
          console.error("Failed to start recording:", result.error);
        } else {
          debugLog("START SUCCEEDED - UI should show recording");
        }
      }
    } catch (error) {
      debugLog("EXCEPTION in handleMicrophoneClick", error);
      setIsRecording(false);
      setRecordingStartTime(null);
      setRecordingElapsedTime(0);
      statusCheckControl.current.recordingInitiatedAt = 0;
      console.error("Error toggling audio recording:", error);
    } finally {
      debugLog("Setting skipStatusChecks timeout for 5 seconds");
      setTimeout(() => {
        statusCheckControl.current.skipStatusChecks = false;
        debugLog("Initialization window CLOSED - status checks now active");
      }, 5000);
    }
  };

  const handleDropdownToggle = (id: string) => {
    setOpenMenu((prev) => {
      const next = prev === id ? null : id;
      onTooltipVisibilityChange(Boolean(next), next ? 225 : 0);
      if (next) {
        window.electronAPI.setInteractiveMouseEvents();
      }
      return next;
    });
  };

  const handleDropdownClose = () => {
    setOpenMenu(null);
    onTooltipVisibilityChange(false, 0);
  };

  const handleMicrophoneMouseEnter = () => {
    window.electronAPI.setInteractiveMouseEvents();
  };

  const handleTooltipVisibilityChange = (visible: boolean, height: number) => {
    settingsOpenRef.current = visible;
    if (visible) {
      setOpenMenu(null);
    }
    (window.electronAPI as any).setMenuPinned?.(
      visible || Boolean(openMenuRef.current),
    );
    onTooltipVisibilityChange(visible, height);
  };

  const handleMicrophoneMouseLeave = () => {
    if (isDraggingRef.current || openMenuRef.current) return;
    window.electronAPI.setIgnoreMouseEvents();
  };

  const startDrag = (e: React.MouseEvent, allowAnyChild = false) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (
      !allowAnyChild &&
      target?.closest("button, input, [role='radio'], [role='dialog'], a")
    ) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    isDraggingRef.current = true;
    const api = window.electronAPI as any;
    api.setInteractiveMouseEvents();
    api.startWindowDrag?.();

    const endDrag = () => {
      if (!isDraggingRef.current) return;
      isDraggingRef.current = false;
      window.removeEventListener("mouseup", endDrag);
      window.removeEventListener("blur", endDrag);
      api.stopWindowDrag?.();
      api.setIgnoreMouseEvents();
    };

    window.addEventListener("mouseup", endDrag);
    window.addEventListener("blur", endDrag);
  };

  return (
    <div ref={toolbarOuterRef} className="select-none">
      <div className="pt-2 w-fit">
        <div
          className="relative z-[150] text-xs text-foreground backdrop-blur-md bg-background/80 rounded-lg py-1 px-1.5 flex items-center justify-start gap-0.5"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
          onMouseEnter={handleMicrophoneMouseEnter}
          onMouseLeave={handleMicrophoneMouseLeave}
          onMouseDown={(e) => startDrag(e, false)}
          title="Drag anywhere on toolbar to move overlay"
        >
          <div className="flex items-center gap-1 rounded px-1.5 py-1 pointer-events-none select-none">
            <span className="text-[10px] leading-none truncate">{formatAccelerator(hotkeys.toggleWindow)}</span>
          </div>

          {(isInitialView || showAskFollowUp) && (
            <div className="flex items-center gap-1 rounded px-1.5 py-1 transition-colors pointer-events-none select-none">
              <span className="text-[10px] leading-none truncate">
                {formatAccelerator(hotkeys.screenshot)}
              </span>
            </div>
          )}

          <div className="flex items-center gap-1 rounded px-1.5 py-1 transition-colors pointer-events-none select-none">
            <span className="text-[10px] leading-none truncate">
              {formatAccelerator(hotkeys.reset)}
            </span>
          </div>

          {isRecording && (
            <div className="flex items-center gap-2 rounded px-2 py-1.5 transition-colors pointer-events-none select-none">
              <span className="text-xs leading-none truncate">Audio Only</span>
              <span className="bg-muted px-1.5 py-0.5 rounded text-xs leading-none">
                {formatAccelerator(hotkeys.audioOnly)}
              </span>
            </div>
          )}

          <button
            className={`flex items-center gap-1.5 rounded px-2 py-1.5 transition-colors cursor-pointer border-0 text-foreground ${
              liveStatus.isLiveAudioActive
                ? "bg-emerald-500/20 hover:bg-emerald-500/30"
                : "bg-transparent hover:bg-muted/50"
            }`}
            onClick={async (e) => {
              e.preventDefault();
              e.stopPropagation();
              await (window.electronAPI as any).toggleLiveAudio();
            }}
            type="button"
            title={
              liveStatus.isLiveAudioActive
                ? `Stop listening (${formatAccelerator(hotkeys.toggleLiveAudio)})`
                : `Start listening (${formatAccelerator(hotkeys.toggleLiveAudio)}) · ${modeDescription(quickConfig.liveModel)}`
            }
          >
            <Radio
              className={`h-3 w-3 ${
                liveStatus.isLiveAudioActive
                  ? liveStatus.isConnected
                    ? "text-emerald-400 animate-pulse"
                    : "text-amber-400 animate-pulse"
                  : ""
              }`}
            />
            <span className="text-xs leading-none truncate">Live</span>
            <span className="bg-muted px-1 py-0.5 rounded text-[10px] leading-none">
              {formatAccelerator(hotkeys.toggleLiveAudio)}
            </span>
          </button>

          <button
            className={`flex items-center gap-1.5 rounded px-2 py-1.5 transition-colors cursor-pointer border-0 text-foreground ${
              liveStatus.isScreenWatchActive
                ? "bg-sky-500/20 hover:bg-sky-500/30"
                : "bg-transparent hover:bg-muted/50"
            }`}
            onClick={async (e) => {
              e.preventDefault();
              e.stopPropagation();
              await (window.electronAPI as any).toggleLiveScreenWatch();
            }}
            type="button"
            title={
              liveStatus.isScreenWatchActive
                ? `Continuous screen watch ON (${formatAccelerator(hotkeys.toggleScreenWatch)} to stop)`
                : `Toggle continuous screen watch (${formatAccelerator(hotkeys.toggleScreenWatch)})`
            }
          >
            <Eye
              className={`h-3 w-3 ${
                liveStatus.isScreenWatchActive ? "text-sky-400 animate-pulse" : ""
              }`}
            />
            <span className="text-xs leading-none truncate">
              {liveStatus.lastSnapshotKB
                ? `${liveStatus.lastSnapshotKB}KB`
                : "Watch"}
            </span>
          </button>

          <button
            className={`relative flex items-center gap-1 rounded px-1.5 py-1.5 transition-colors cursor-pointer border-0 text-foreground ${
              isResponseOpen
                ? "bg-muted/70"
                : "bg-transparent hover:bg-muted/50"
            }`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleResponse?.();
            }}
            type="button"
            title={
              isResponseOpen
                ? "Close AI Response panel"
                : "Open AI Response panel (ask/type before sending a request)"
            }
          >
            <MessageSquare className="h-3 w-3" />
            <span className="text-xs leading-none truncate">Panel</span>
          </button>

          <button
            className={`relative flex items-center gap-1 rounded px-1.5 py-1.5 transition-colors cursor-pointer border-0 text-foreground ${
              isNotesOpen
                ? "bg-amber-500/20 text-amber-100"
                : "bg-transparent hover:bg-muted/50"
            }`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleNotes?.();
            }}
            type="button"
            title={
              isNotesOpen
                ? "Close Notes panel"
                : "Open Notes & Recently Viewed panel"
            }
          >
            <StickyNote
              className={`h-3 w-3 ${isNotesOpen ? "text-amber-300" : ""}`}
            />
            <span className="text-xs leading-none truncate">Notes</span>
          </button>

          <button
            className={`relative flex items-center gap-1 rounded px-1.5 py-1.5 transition-colors cursor-pointer border-0 text-foreground ${
              isLogsOpen
                ? "bg-muted/70"
                : "bg-transparent hover:bg-muted/50"
            }`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleLogs?.();
            }}
            type="button"
            title={`Toggle API & Error Logs tab (${formatAccelerator(hotkeys.toggleLogs)})`}
          >
            <ScrollText className="h-3 w-3" />
            <span className="text-xs leading-none truncate">Logs</span>
            {unreadErrors > 0 && !isLogsOpen && (
              <span className="bg-red-500 text-white text-[9px] font-bold px-1 rounded-full leading-none min-w-[14px] h-[14px] flex items-center justify-center">
                {unreadErrors}
              </span>
            )}
          </button>

          <button
            className="flex items-center gap-2 rounded px-2 py-1.5 transition-colors cursor-pointer hover:bg-muted/50 bg-transparent border-0 text-foreground"
            onClick={handleMicrophoneClick}
            type="button"
            title={
              isRecording
                ? `Recording for ${formatElapsedTime(
                    recordingElapsedTime,
                  )} - Click to stop`
                : "Start recording audio (system + microphone if available)"
            }
          >
            <span className="text-xs leading-none truncate">
              {isRecording ? formatElapsedTime(recordingElapsedTime) : "00:00"}
            </span>
            <div className="flex gap-1 flex-shrink-0">
              <MicrophoneIcon isRecording={isRecording} className="h-3 w-3" />
            </div>
          </button>

          <div className="mx-1 h-4 w-px bg-border" />

          <button
            className={`relative flex items-center gap-1 rounded px-1.5 py-1.5 transition-colors cursor-pointer border-0 text-foreground ${
              clickThrough
                ? "bg-amber-500/25 text-amber-200 hover:bg-amber-500/35"
                : "bg-transparent hover:bg-muted/50"
            }`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleClickThrough?.();
            }}
            type="button"
            title={
              clickThrough
                ? "Click-through ON: clicks pass through the response panel to apps underneath (click to interact/scroll)"
                : "Enable click-through so you can click apps under the response panel"
            }
          >
            <MousePointerClick className="h-3 w-3" />
          </button>

          <button
            className="flex items-center gap-1 rounded px-1 py-1.5 transition-colors cursor-grab active:cursor-grabbing hover:bg-muted/50 bg-transparent border-0 text-foreground select-none"
            onMouseDown={(e) => startDrag(e, true)}
            type="button"
            title="Drag anywhere on toolbar to move window (or press ⌘ + Arrow keys)"
          >
            <GripVertical className="h-4 w-4" />
          </button>

          <Tooltip
            config={quickConfig}
            onVisibilityChange={handleTooltipVisibilityChange}
            trigger={<Settings className="h-4 w-4" />}
          />
        </div>

        {/* Secondary Toolbar: compact 2-row layout */}
        <div
          className="relative z-[110] mt-1 text-[10px] text-foreground backdrop-blur-md bg-background/80 border border-border/40 rounded-lg py-1 px-2 flex flex-col gap-1 max-w-[596px]"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
          onMouseEnter={handleMicrophoneMouseEnter}
          onMouseLeave={handleMicrophoneMouseLeave}
          onMouseDown={(e) => {
            const target = e.target as HTMLElement | null;
            if (target?.closest("button, input, [role='radio']")) return;
            startDrag(e, false);
          }}
        >
          {/* Row 1: AI, Live, Think, Role, Lang, Max */}
          <div className="relative z-[30] flex items-center gap-1 flex-nowrap whitespace-nowrap">
            <div className="flex items-center gap-0.5 text-muted-foreground">
              <span>AI</span>
              <QuickSelect
                id="ai-model"
                value={quickConfig.model}
                options={modelOptions(AI_MODEL_QUICK_OPTIONS, quickConfig.customModels.ai, quickConfig.model)}
                isOpen={openMenu === "ai-model"}
                onToggle={handleDropdownToggle}
                onClose={handleDropdownClose}
                onChange={(model) => updateQuickConfig({ model })}
                title="Answers one-shot requests and Transcribe 1 questions"
              />
            </div>

            <div className="flex items-center gap-0.5 text-muted-foreground">
              <span>Live</span>
              <QuickSelect
                id="live-model"
                value={quickConfig.liveModel}
                options={modelOptions(LIVE_MODEL_QUICK_OPTIONS, quickConfig.customModels.live, quickConfig.liveModel)}
                isOpen={openMenu === "live-model"}
                onToggle={handleDropdownToggle}
                onClose={handleDropdownClose}
                onChange={(liveModel) => updateQuickConfig({ liveModel })}
                title={modeDescription(quickConfig.liveModel) + " · Switches Live automatically without disconnecting."}
              />
            </div>

            <QuickSelect
              id="thinking"
              value={quickConfig.thinkingLevel}
              options={THINKING_QUICK_OPTIONS}
              isOpen={openMenu === "thinking"}
              onToggle={handleDropdownToggle}
              onClose={handleDropdownClose}
              onChange={(thinkingLevel) =>
                updateQuickConfig({ thinkingLevel })
              }
              title="Thinking depth (auto-clamped to each model's supported range)"
            />

            <span className="h-3 w-px bg-border/60 mx-0.5" />

            <QuickSelect
              id="role"
              value={quickConfig.interviewRole}
              options={ROLE_QUICK_OPTIONS}
              isOpen={openMenu === "role"}
              onToggle={handleDropdownToggle}
              onClose={handleDropdownClose}
              onChange={(interviewRole) => updateQuickConfig({ interviewRole })}
              title="Interview role preset (updates active Live session & One-Shot immediately)"
            />

            <QuickSelect
              id="lang"
              value={quickConfig.codingLanguage}
              options={LANG_QUICK_OPTIONS}
              isOpen={openMenu === "lang"}
              onToggle={handleDropdownToggle}
              onClose={handleDropdownClose}
              onChange={(codingLanguage) => updateQuickConfig({ codingLanguage })}
              title="Default coding language for DSA / code answers (default: Java; updates Live immediately)"
            />

            <div
              className="ml-auto flex items-center gap-0.5"
              title="Max output tokens per reply in multiples of 500 (500–8000). Applies immediately to One-Shot and on next Live session."
            >
              <button
                type="button"
                disabled={quickConfig.maxOutputTokens <= 500}
                onClick={(e) => {
                  e.stopPropagation();
                  const next = Math.max(500, quickConfig.maxOutputTokens - 500);
                  updateQuickConfig({ maxOutputTokens: next });
                }}
                className="bg-muted/70 hover:bg-muted disabled:opacity-35 text-foreground rounded px-1 py-0.5 text-[10px] font-bold leading-none border-0"
                title="Decrease max output tokens by 500"
              >
                −
              </button>
              <span className="min-w-[28px] text-center text-[9.5px] text-foreground/90 tabular-nums">
                {quickConfig.maxOutputTokens}
              </span>
              <button
                type="button"
                disabled={quickConfig.maxOutputTokens >= 8000}
                onClick={(e) => {
                  e.stopPropagation();
                  const next = Math.min(8000, quickConfig.maxOutputTokens + 500);
                  updateQuickConfig({ maxOutputTokens: next });
                }}
                className="bg-muted/70 hover:bg-muted disabled:opacity-35 text-foreground rounded px-1 py-0.5 text-[10px] font-bold leading-none border-0"
                title="Increase max output tokens by 500"
              >
                +
              </button>
            </div>
          </div>

          {/* Row 2: Files, CV/JD toggles, Audio/Sys/Mic, VAD, Token Meter & Opacity */}
          <div className="relative z-[20] pt-1 border-t border-border/35 flex items-center gap-1 flex-nowrap whitespace-nowrap">
            {/* Reference Files controls */}
            <div ref={filesWrapRef} className="relative flex items-center gap-1">
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setFileNotice(null);
                  refreshRefFiles();
                  handleDropdownToggle("files");
                }}
                className={`flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] border-0 transition-colors ${
                  enabledRefCount > 0
                    ? "bg-emerald-500/20 text-emerald-300"
                    : openMenu === "files"
                      ? "bg-muted text-foreground"
                      : "bg-muted/70 hover:bg-muted text-foreground"
                }`}
                title="Open Reference Files list (add/remove CV, JD, or files, or send once to Live)"
              >
                <Paperclip className="h-2.5 w-2.5" />
                <span>
                  {refFiles.length > 0
                    ? `${enabledRefCount}/${refFiles.length}`
                    : "Files"}
                </span>
              </button>

              {cvFiles.length > 0 && (() => {
                const cvOn = cvFiles.some((f) => f.enabled);
                return (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      handleToggleKind("cv");
                    }}
                    className={`rounded px-1 py-0.5 text-[9.5px] font-semibold border transition-colors ${
                      cvOn
                        ? "bg-emerald-500/25 hover:bg-emerald-500/35 text-emerald-200 border-emerald-400/50"
                        : "bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border-amber-400/40"
                    }`}
                    title={
                      cvOn
                        ? `CV context ON (${cvFiles.filter((f) => f.enabled).map((f) => f.name).join(", ")}). Sent in One-Shot & pinned on Live start. Click to turn OFF.`
                        : `CV context OFF (not sent). Click to turn ON.`
                    }
                  >
                    {cvOn ? "CV:ON" : "CV:OFF"}
                  </button>
                );
              })()}

              {jdFiles.length > 0 && (() => {
                const jdOn = jdFiles.some((f) => f.enabled);
                return (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      handleToggleKind("jd");
                    }}
                    className={`rounded px-1 py-0.5 text-[9.5px] font-semibold border transition-colors ${
                      jdOn
                        ? "bg-sky-500/25 hover:bg-sky-500/35 text-sky-200 border-sky-400/50"
                        : "bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border-amber-400/40"
                    }`}
                    title={
                      jdOn
                        ? `JD context ON (${jdFiles.filter((f) => f.enabled).map((f) => f.name).join(", ")}). Sent in One-Shot & pinned on Live start. Click to turn OFF.`
                        : `JD context OFF (not sent). Click to turn ON.`
                    }
                  >
                    {jdOn ? "JD:ON" : "JD:OFF"}
                  </button>
                );
              })()}

              {otherRefFiles.length > 0 && (() => {
                const refOn = otherRefFiles.some((f) => f.enabled);
                return (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      handleToggleKind("ref");
                    }}
                    className={`rounded px-1 py-0.5 text-[9.5px] font-semibold border transition-colors ${
                      refOn
                        ? "bg-emerald-500/25 hover:bg-emerald-500/35 text-emerald-200 border-emerald-400/50"
                        : "bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border-amber-400/40"
                    }`}
                    title={
                      refOn
                        ? `Reference file(s) ON (${otherRefFiles.filter((f) => f.enabled).map((f) => f.name).join(", ")}). Click to turn OFF.`
                        : `Reference file(s) OFF (not sent). Click to turn ON.`
                    }
                  >
                    {refOn ? "Ref:ON" : "Ref:OFF"}
                  </button>
                );
              })()}

              <AnimatePresence>
                {openMenu === "files" && (
                  <motion.div
                    initial={{ opacity: 0, y: -4, scale: 0.97 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -4, scale: 0.97 }}
                    transition={{ duration: 0.12, ease: "easeOut" }}
                    onMouseDown={(e) => e.stopPropagation()}
                    className="absolute left-0 top-full mt-1.5 w-[310px] max-w-[calc(100vw-40px)] rounded-md bg-zinc-900/95 backdrop-blur-md border border-border/70 shadow-xl p-2 z-[160] space-y-2 whitespace-normal"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-[10px] font-semibold text-foreground">
                        Reference Files (CV / JD)
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={async (e) => {
                            e.stopPropagation();
                            setFileNotice(null);
                            const res = await (
                              window.electronAPI as any
                            ).addRefFiles?.("cv");
                            if (res?.success && Array.isArray(res.files)) {
                              setRefFiles(res.files);
                            } else if (res?.error) {
                              setFileNotice(res.error);
                            }
                          }}
                          className="flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-400/40 text-[9px] font-semibold"
                          title="Upload Resume / CV"
                        >
                          <Plus className="h-2.5 w-2.5" />
                          CV
                        </button>
                        <button
                          type="button"
                          onClick={async (e) => {
                            e.stopPropagation();
                            setFileNotice(null);
                            const res = await (
                              window.electronAPI as any
                            ).addRefFiles?.("jd");
                            if (res?.success && Array.isArray(res.files)) {
                              setRefFiles(res.files);
                            } else if (res?.error) {
                              setFileNotice(res.error);
                            }
                          }}
                          className="flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-sky-500/20 hover:bg-sky-500/30 text-sky-200 border border-sky-400/40 text-[9px] font-semibold"
                          title="Upload Job Description (JD)"
                        >
                          <Plus className="h-2.5 w-2.5" />
                          JD
                        </button>
                        <button
                          type="button"
                          onClick={async (e) => {
                            e.stopPropagation();
                            setFileNotice(null);
                            const res = await (
                              window.electronAPI as any
                            ).addRefFiles?.("ref");
                            if (res?.success && Array.isArray(res.files)) {
                              setRefFiles(res.files);
                            } else if (res?.error) {
                              setFileNotice(res.error);
                            }
                          }}
                          className="flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-primary/80 hover:bg-primary text-primary-foreground text-[9px] font-medium border-0"
                          title="Add any PDF, image, code, or notes"
                        >
                          <Plus className="h-2.5 w-2.5" />
                          File
                        </button>
                      </div>
                    </div>

                    {refFiles.length === 0 ? (
                      <div className="text-[10px] text-muted-foreground py-2 text-center">
                        Upload your <span className="text-emerald-200 font-semibold">CV</span>,{" "}
                        <span className="text-sky-200 font-semibold">JD</span>, or reference file.
                        Off by default — toggle ON or send once to Live.
                      </div>
                    ) : (
                      <div className="max-h-[150px] overflow-y-auto space-y-1">
                        {refFiles.map((f) => {
                          const kind = getFileKind(f);
                          const nextKind =
                            kind === "ref" ? "cv" : kind === "cv" ? "jd" : "ref";
                          return (
                          <div
                            key={f.id}
                            className="flex items-center gap-1.5 rounded px-1.5 py-1 bg-muted/40 border border-border/30"
                          >
                            <button
                              type="button"
                              onClick={async (e) => {
                                e.stopPropagation();
                                await handleToggleRefFile(f.id);
                              }}
                              className={`px-1.5 py-0.5 rounded text-[9px] font-semibold border flex-shrink-0 transition-colors ${
                                f.enabled
                                  ? "bg-emerald-500/25 hover:bg-emerald-500/35 text-emerald-200 border-emerald-400/50"
                                  : "bg-zinc-700/70 hover:bg-zinc-600/70 text-zinc-300 border-zinc-500/40"
                              }`}
                              title="Toggle including this file in One-Shot AI requests (cached 48h, zero re-uploads)"
                            >
                              {f.enabled ? "ON" : "OFF"}
                            </button>
                            <button
                              type="button"
                              onClick={async (e) => {
                                e.stopPropagation();
                                const res = await (
                                  window.electronAPI as any
                                ).setRefFileKind?.({ id: f.id, kind: nextKind });
                                if (res?.success && Array.isArray(res.files)) {
                                  setRefFiles(res.files);
                                }
                              }}
                              className={`px-1 py-0.5 rounded text-[8px] font-bold uppercase border flex-shrink-0 ${
                                kind === "jd"
                                  ? "bg-sky-500/20 text-sky-200 border-sky-400/40"
                                  : kind === "cv"
                                    ? "bg-emerald-500/20 text-emerald-200 border-emerald-400/40"
                                    : "bg-zinc-700/50 text-zinc-300 border-zinc-600/40"
                              }`}
                              title="Click to cycle tag: REF → CV → JD"
                            >
                              {kind}
                            </button>
                            <div className="min-w-0 flex-1">
                              <div className="text-[10px] text-foreground truncate">
                                {f.name}
                              </div>
                              <div className="text-[9px] text-muted-foreground">
                                {f.compressed && f.originalSize
                                  ? `${Math.max(1, Math.round(f.originalSize / 1024))}KB→${Math.max(1, Math.round(f.size / 1024))}KB`
                                  : `${Math.max(1, Math.round(f.size / 1024))}KB`}
                                {f.fileUri ? " • cached 48h" : ""}
                                {f.lastSentToLiveAt ? " • in Live" : ""}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={async (e) => {
                                e.stopPropagation();
                                const res = await (
                                  window.electronAPI as any
                                ).sendRefFileToLive?.(f.id);
                                if (res?.success) {
                                  if (Array.isArray(res.files)) setRefFiles(res.files);
                                  setFileNotice(
                                    res.note
                                      ? `Sent "${f.name}" once to Live (${res.note})`
                                      : `Sent "${f.name}" once to Live`,
                                  );
                                } else {
                                  setFileNotice(res?.error || "Failed sending to Live");
                                }
                              }}
                              className="px-1.5 py-0.5 rounded bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 text-[9px] border-0 flex-shrink-0"
                              title="Include once with the next Live answer"
                            >
                              → Live
                            </button>
                            <button
                              type="button"
                              onClick={async (e) => {
                                e.stopPropagation();
                                const res = await (
                                  window.electronAPI as any
                                ).removeRefFile?.(f.id);
                                if (res?.success) setRefFiles(res.files);
                              }}
                              className="p-0.5 rounded bg-transparent hover:bg-destructive/30 text-muted-foreground hover:text-red-300 border-0 flex-shrink-0"
                              title="Remove file"
                            >
                              <X className="h-2.5 w-2.5" />
                            </button>
                          </div>
                          );
                        })}
                      </div>
                    )}

                    {fileNotice && (
                      <div className="text-[9px] text-amber-300 px-1">
                        {fileNotice}
                      </div>
                    )}
                    <div className="text-[9px] text-muted-foreground/80 border-t border-border/40 pt-1">
                      <span className="text-emerald-300 font-semibold">ON</span> =
                      include in One-Shot &amp; pin on Live start.{" "}
                      <span className="text-sky-300">→ Live</span> = inject now.
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            <span className="h-3 w-px bg-border/60" />

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                updateQuickConfig({
                  liveAudioMode:
                    quickConfig.liveAudioMode === "system" ? "mixed" : "system",
                });
              }}
              className="bg-muted/70 hover:bg-muted text-foreground rounded px-1.5 py-0.5 text-[9.5px] border-0 cursor-pointer"
              title="Toggle Live audio source (Interviewer system audio only vs System + Mic)"
            >
              {quickConfig.liveAudioMode === "system" ? "SysOnly" : "Sys+Mic"}
            </button>

            {(() => {
              const sysPct = Math.round((liveStatus.sysPeak || 0) * 100);
              const micPct = Math.round((liveStatus.micPeak || 0) * 100);
              const sysLiveOk =
                liveStatus.isLiveAudioActive &&
                liveStatus.sysActive &&
                (liveStatus.sysNonZero || 0) > 0;
              const sysSilent =
                liveStatus.isLiveAudioActive &&
                liveStatus.sysActive &&
                (liveStatus.sysNonZero || 0) === 0;
              const sysDenied = perms.screen === "denied" || perms.screen === "restricted";

              const micLiveOk =
                liveStatus.isLiveAudioActive &&
                liveStatus.micActive &&
                (liveStatus.micNonZero || 0) > 0;
              const micSilent =
                liveStatus.isLiveAudioActive &&
                liveStatus.micActive &&
                (liveStatus.micNonZero || 0) === 0;
              const micOffInSysOnly =
                liveStatus.isLiveAudioActive && !liveStatus.micActive;
              const micDenied = perms.mic === "denied" || perms.mic === "restricted";
              const micGranted = perms.mic === "granted";

              const openPrivacy = (
                e: React.MouseEvent,
                pane: "microphone" | "audio",
              ) => {
                e.stopPropagation();
                (window.electronAPI as any).openPrivacySettings?.(pane);
              };

              return (
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={(e) => openPrivacy(e, "audio")}
                    className={`flex items-center gap-1 rounded px-1 py-0.5 text-[9.5px] border-0 tabular-nums ${
                      sysLiveOk
                        ? "bg-emerald-500/20 text-emerald-200"
                        : sysSilent
                          ? "bg-amber-500/20 text-amber-200"
                          : sysDenied
                            ? "bg-red-500/20 text-red-200"
                            : "bg-muted/60 hover:bg-muted text-muted-foreground"
                    }`}
                    title={
                      sysLiveOk
                        ? `System Audio receiving signal (peak ${sysPct}%). Click to open privacy settings.`
                        : sysSilent
                          ? "System Audio tap is running but receiving silence."
                          : `System Audio status (Screen permission: ${perms.screen}). Click to open privacy settings.`
                    }
                  >
                    <span
                      className={`inline-block h-1.5 w-1.5 rounded-full ${
                        sysLiveOk
                          ? "bg-emerald-400"
                          : sysSilent
                            ? "bg-amber-400"
                            : sysDenied
                              ? "bg-red-400"
                              : "bg-zinc-400"
                      }`}
                    />
                    <span>
                      {liveStatus.isLiveAudioActive && liveStatus.sysActive
                        ? `Sys ${sysPct}%`
                        : sysDenied
                          ? "Sys!"
                          : "Sys"}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={(e) => openPrivacy(e, "microphone")}
                    className={`flex items-center gap-1 rounded px-1 py-0.5 text-[9.5px] border-0 tabular-nums ${
                      micLiveOk
                        ? "bg-emerald-500/20 text-emerald-200"
                        : micSilent
                          ? "bg-amber-500/20 text-amber-200"
                          : micDenied
                            ? "bg-red-500/20 text-red-200"
                            : micOffInSysOnly
                              ? "bg-muted/40 text-muted-foreground"
                              : micGranted
                                ? "bg-muted/60 hover:bg-muted text-foreground/85"
                                : "bg-muted/60 hover:bg-muted text-muted-foreground"
                    }`}
                    title={
                      micLiveOk
                        ? `Mic active and receiving audio (peak ${micPct}%). Click to open privacy settings.`
                        : micSilent
                          ? "Mic active but silent (0%)."
                          : micOffInSysOnly
                            ? "Mic OFF (system-only mode)."
                            : `Microphone permission: ${perms.mic}. Click to open privacy settings.`
                    }
                  >
                    <span
                      className={`inline-block h-1.5 w-1.5 rounded-full ${
                        micLiveOk
                          ? "bg-emerald-400"
                          : micSilent
                            ? "bg-amber-400"
                            : micDenied
                              ? "bg-red-400"
                              : micOffInSysOnly
                                ? "bg-zinc-500"
                                : micGranted
                                  ? "bg-emerald-400/80"
                                  : "bg-zinc-400"
                      }`}
                    />
                    <span>
                      {micLiveOk || micSilent
                        ? `Mic ${micPct}%`
                        : micOffInSysOnly
                          ? "Mic off"
                          : micDenied
                            ? "Mic!"
                            : "Mic"}
                    </span>
                  </button>
                </div>
              );
            })()}

            <QuickSelect
              id="vad"
              value={quickConfig.vadMode}
              options={VAD_QUICK_OPTIONS}
              isOpen={openMenu === "vad"}
              onToggle={handleDropdownToggle}
              onClose={handleDropdownClose}
              onChange={(vadMode) =>
                updateQuickConfig({
                  vadMode: vadMode as "normal" | "calm" | "patient",
                })
              }
              title="VAD backchannel tuning (Calm 1.8s / Patient 2.4s / Fast 1.3s; restart Live to apply)"
            />

            <button
              type="button"
              onClick={async (e) => {
                e.stopPropagation();
                if (usageStats.totalTokens === 0) return;
                const res = await (window.electronAPI as any).resetUsageStats?.();
                if (res?.success && res.stats) setUsageStats(res.stats);
              }}
              className="ml-auto bg-muted/70 hover:bg-muted text-foreground/90 rounded px-1.5 py-0.5 text-[9.5px] border-0 tabular-nums"
              title={`Total (${usageStats.requests} req): ${usageStats.totalTokens.toLocaleString()} tok (~$${usageStats.estimatedUsd.toFixed(3)} / ~₹${usageStats.estimatedInr.toFixed(1)})${
                usageStats.directAudio && usageStats.directAudio.requests > 0
                  ? `\nDirect 3.8 Flash (${usageStats.directAudio.requests} req): in=${usageStats.directAudio.inputTokens.toLocaleString()}, out=${usageStats.directAudio.outputTokens.toLocaleString()}, total=${usageStats.directAudio.totalTokens.toLocaleString()} (~₹${usageStats.directAudio.estimatedInr.toFixed(1)})`
                  : ""
              }\nClick to reset meter.`}
            >
              {usageStats.totalTokens >= 1000
                ? `${(usageStats.totalTokens / 1000).toFixed(1)}k`
                : usageStats.totalTokens}{" "}
              • ₹{Math.round(usageStats.estimatedInr)}
              {usageStats.directAudio && usageStats.directAudio.requests > 0
                ? ` (D:${usageStats.directAudio.totalTokens >= 1000 ? `${(usageStats.directAudio.totalTokens / 1000).toFixed(1)}k` : usageStats.directAudio.totalTokens})`
                : ""}
            </button>

            <div
              className="flex items-center gap-0.5"
              title={`Overlay opacity (${formatAccelerator(hotkeys.opacityDown)} decrease / ${formatAccelerator(hotkeys.opacityUp)} increase)`}
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  (window.electronAPI as any).adjustWindowOpacity?.(-0.1);
                }}
                className="bg-muted/70 hover:bg-muted text-foreground rounded px-1 py-0.5 text-[10px] font-bold leading-none border-0"
                title={`Decrease opacity (${formatAccelerator(hotkeys.opacityDown)})`}
              >
                −
              </button>
              <span className="min-w-[26px] text-center text-[9.5px] text-foreground/90 tabular-nums">
                {Math.round(opacity * 100)}%
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  (window.electronAPI as any).adjustWindowOpacity?.(0.1);
                }}
                className="bg-muted/70 hover:bg-muted text-foreground rounded px-1 py-0.5 text-[10px] font-bold leading-none border-0"
                title={`Increase opacity (${formatAccelerator(hotkeys.opacityUp)})`}
              >
                +
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
