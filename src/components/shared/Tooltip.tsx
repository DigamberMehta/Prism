import { motion } from "framer-motion";
import { Lock, Unlock } from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  AI_MODEL_QUICK_OPTIONS,
  LIVE_MODEL_QUICK_OPTIONS,
  CustomModels,
  modeDescription,
  modelOptions,
} from "./models";
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_META,
  ShortcutAction,
  ShortcutMap,
  eventToAccelerator,
  formatAccelerator,
} from "./hotkeys";

interface Settings {
  apiKey: string;
  model: string;
  liveModel: string;
  customModels: CustomModels;
  liveAudioMode: "system" | "mixed";
  thinkingLevel: string;
  maxOutputTokens: number;
  silenceThreshold: number;
}

interface PinStatus {
  hasPin: boolean;
  unlocked: boolean;
  unlockExpiresInSeconds: number;
  failedAttempts: number;
  locked: boolean;
  remainingSeconds: number;
  attemptsBeforeLockout: number;
}

export interface TooltipProps {
  config: Settings;
  onVisibilityChange: (visible: boolean, height: number) => void;
  trigger: React.ReactNode;
}

const emptyPinStatus: PinStatus = {
  hasPin: false,
  unlocked: true,
  unlockExpiresInSeconds: 0,
  failedAttempts: 0,
  locked: false,
  remainingSeconds: 0,
  attemptsBeforeLockout: 5,
};

const groups = {
  ai: { title: "AI answer model", field: "model", options: AI_MODEL_QUICK_OPTIONS },
  live: { title: "Live mode", field: "liveModel", options: LIVE_MODEL_QUICK_OPTIONS },
} as const;
type Group = keyof typeof groups;
const selectStyle = "w-full h-10 rounded-lg bg-zinc-900 border border-zinc-700 px-3 text-xs focus:border-zinc-400";
const action = "text-xs text-sky-300 bg-sky-400/10 px-3 py-1 rounded-lg hover:bg-sky-400/20";

function formatTimer(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
  return `${secs}s`;
}

function onlyDigits6(val: string): string {
  return val.replace(/\D/g, "").slice(0, 6);
}

export default function Tooltip({ trigger, config, onVisibilityChange }: TooltipProps) {
  const [draft, setDraft] = useState(config);
  const [tab, setTab] = useState<"general" | "hotkeys" | "pin">("general");
  const [shortcutsDraft, setShortcutsDraft] = useState<ShortcutMap>(DEFAULT_SHORTCUTS);
  const [recordingAction, setRecordingAction] = useState<ShortcutAction | null>(null);
  const recordingActionRef = useRef<ShortcutAction | null>(null);
  recordingActionRef.current = recordingAction;

  const [pinStatus, setPinStatus] = useState<PinStatus>(emptyPinStatus);
  const [unlockPin, setUnlockPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [currentPin, setCurrentPin] = useState("");
  const [pinMessage, setPinMessage] = useState("");
  const [pinBusy, setPinBusy] = useState(false);

  const [editor, setEditor] = useState<{ group: Group; original?: string; id: string; name: string } | null>(null);
  const [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  function close() {
    if (recordingActionRef.current) {
      setRecordingAction(null);
      window.electronAPI.setShortcutCaptureMode?.(false);
    }
    window.electronAPI.lockApiPin?.().catch(() => {});
    setVisible(false);
    window.electronAPI.setIgnoreMouseEvents();
  }

  async function refreshPinStatus() {
    try {
      const res = await window.electronAPI.getApiPinStatus?.();
      if (res?.success && res.status) {
        setPinStatus(res.status);
      }
    } catch {
      // ignore
    }
  }

  // Open/close lifecycle ONLY depends on `visible` so recording a hotkey
  // never shrinks/re-expands the window (blink) or reloads stale shortcuts!
  useEffect(() => {
    if (!visible) return;
    window.electronAPI.setSettingsOpen(true);
    window.electronAPI
      .getShortcuts?.()
      .then((res) => {
        if (res?.success && res.bindings) {
          setShortcutsDraft({ ...DEFAULT_SHORTCUTS, ...res.bindings });
        }
      })
      .catch(() => {});
    refreshPinStatus();

    const outside = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) close();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !recordingActionRef.current) close();
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      window.electronAPI.setShortcutCaptureMode?.(false);
      window.electronAPI.lockApiPin?.().catch(() => {});
      window.electronAPI.setSettingsOpen(false);
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [visible]);

  // Countdown tick for lockout timer or unlock expiry timer
  useEffect(() => {
    if (!visible) return;
    if (!pinStatus.locked && !pinStatus.unlocked) return;
    const id = setInterval(() => {
      setPinStatus((prev) => {
        if (prev.locked) {
          const nextSec = Math.max(0, prev.remainingSeconds - 1);
          if (nextSec === 0) {
            refreshPinStatus();
            return { ...prev, locked: false, remainingSeconds: 0 };
          }
          return { ...prev, remainingSeconds: nextSec };
        }
        if (prev.hasPin && prev.unlocked) {
          const nextExp = Math.max(0, prev.unlockExpiresInSeconds - 1);
          if (nextExp === 0) {
            refreshPinStatus();
            return { ...prev, unlocked: false, unlockExpiresInSeconds: 0 };
          }
          return { ...prev, unlockExpiresInSeconds: nextExp };
        }
        return prev;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [visible, pinStatus.locked, pinStatus.unlocked, pinStatus.hasPin]);

  // Capture key combinations while a hotkey slot is armed (global shortcuts are paused).
  useEffect(() => {
    if (!recordingAction || !visible) return;
    window.electronAPI.setShortcutCaptureMode?.(true);
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecordingAction(null);
        return;
      }
      if (e.key === "Backspace" || e.key === "Delete") {
        const meta = SHORTCUT_META.find((m) => m.action === recordingAction);
        if (meta) {
          setShortcutsDraft((prev) => ({
            ...prev,
            [recordingAction]: meta.defaultKey,
          }));
        }
        setRecordingAction(null);
        return;
      }
      const accel = eventToAccelerator(e);
      if (!accel) return;
      setShortcutsDraft((prev) => ({ ...prev, [recordingAction]: accel }));
      setError("");
      setRecordingAction(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.electronAPI.setShortcutCaptureMode?.(false);
    };
  }, [recordingAction, visible]);

  useEffect(() => {
    // The panel is already included in the parent scrollHeight.
    onVisibilityChange(visible, 0);
  }, [visible, onVisibilityChange]);

  function changeModels(group: Group, value: string, list = draft.customModels[group]) {
    setDraft({
      ...draft,
      [groups[group].field]: value,
      customModels: { ...draft.customModels, [group]: list },
    });
    setError("");
    setEditor(null);
  }

  async function handleUnlockPin() {
    if (pinStatus.locked || pinBusy) return;
    setError("");
    setPinMessage("");
    setPinBusy(true);
    try {
      const res = await window.electronAPI.verifyApiPin(unlockPin);
      if (res?.status) setPinStatus(res.status);
      if (res?.success) {
        setUnlockPin("");
        setPinMessage("API key unlocked for 2 minutes.");
      } else {
        setUnlockPin("");
        setError(res?.error || "Wrong PIN.");
      }
    } finally {
      setPinBusy(false);
    }
  }

  async function handleSetInitialPin() {
    setError("");
    setPinMessage("");
    if (newPin.length !== 6) return setError("PIN must be exactly 6 digits.");
    if (newPin !== confirmPin) return setError("PIN and confirmation do not match.");
    setPinBusy(true);
    try {
      const res = await window.electronAPI.setApiPin(newPin);
      if (res?.status) setPinStatus(res.status);
      if (res?.success) {
        setNewPin("");
        setConfirmPin("");
        setPinMessage("6-digit PIN enabled. Required to change the API key.");
      } else {
        setError(res?.error || "Could not set PIN.");
      }
    } finally {
      setPinBusy(false);
    }
  }

  async function handleChangePin() {
    if (pinStatus.locked || pinBusy) return;
    setError("");
    setPinMessage("");
    if (newPin.length !== 6) return setError("New PIN must be exactly 6 digits.");
    if (newPin !== confirmPin) return setError("New PIN and confirmation do not match.");
    setPinBusy(true);
    try {
      const res = await window.electronAPI.changeApiPin({ currentPin, newPin });
      if (res?.status) setPinStatus(res.status);
      if (res?.success) {
        setCurrentPin("");
        setNewPin("");
        setConfirmPin("");
        setPinMessage("PIN updated successfully.");
      } else {
        setCurrentPin("");
        setError(res?.error || "Could not change PIN.");
      }
    } finally {
      setPinBusy(false);
    }
  }

  async function handleRemovePin() {
    if (pinStatus.locked || pinBusy) return;
    setError("");
    setPinMessage("");
    if (!currentPin) return setError("Enter your current 6-digit PIN to remove it.");
    setPinBusy(true);
    try {
      const res = await window.electronAPI.removeApiPin(currentPin);
      if (res?.status) setPinStatus(res.status);
      if (res?.success) {
        setCurrentPin("");
        setNewPin("");
        setConfirmPin("");
        setPinMessage("PIN removed.");
      } else {
        setCurrentPin("");
        setError(res?.error || "Could not remove PIN.");
      }
    } finally {
      setPinBusy(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    e.stopPropagation();
    setPinMessage("");
    if (editor) {
      const { group, original } = editor;
      const value = editor.id.trim().replace(/^models\//, "");
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) {
        return setError("Enter a Gemini model ID using letters, numbers, dots, underscores or hyphens.");
      }
      if (/(?:^|-)(?:live|audio|tts)(?:-|$)/i.test(value)) {
        return setError("Add a text model here. Choose native audio from the Live mode list.");
      }
      const list = draft.customModels[group].filter((item) => item.value !== original);
      if ([...groups[group].options, ...list].some((item) => item.value === value)) {
        return setError("That model is already in this list.");
      }
      changeModels(group, value, [...list, { value, label: editor.name.trim() || value }]);
      return;
    }
    if (tab === "pin") {
      if (pinStatus.hasPin) {
        if (currentPin || newPin || confirmPin) await handleChangePin();
        else if (unlockPin) await handleUnlockPin();
      } else {
        await handleSetInitialPin();
      }
      return;
    }
    if (tab === "hotkeys") {
      setSaving(true);
      setError("");
      try {
        const res = await window.electronAPI.setShortcuts(shortcutsDraft);
        if (res?.success) {
          close();
        } else {
          setError(res?.error || "Could not save hotkeys.");
        }
      } catch {
        setError("Could not save hotkeys.");
      } finally {
        setSaving(false);
      }
      return;
    }
    if (!draft.apiKey.trim()) return setError("Enter your Gemini API key to save.");
    setSaving(true);
    setError("");
    try {
      const {
        apiKey,
        model,
        liveModel,
        customModels,
        liveAudioMode,
        thinkingLevel,
        maxOutputTokens,
        silenceThreshold,
      } = draft;
      const result: any = await window.electronAPI.setApiConfig({
        apiKey: apiKey.trim(),
        model,
        liveModel,
        customModels,
        liveAudioMode,
        thinkingLevel,
        maxOutputTokens,
        silenceThreshold,
      });
      if (!result.success) {
        if (result.pinStatus) setPinStatus(result.pinStatus);
        setError(result.error || "Could not save settings.");
        return;
      }
      const hkRes = await window.electronAPI.setShortcuts(shortcutsDraft);
      if (!hkRes?.success) {
        setTab("hotkeys");
        setError(hkRes?.error || "Settings saved, but hotkeys could not be applied.");
        return;
      }
      close();
    } catch {
      setError("Could not save settings.");
    } finally {
      setSaving(false);
    }
  }

  function modelPicker(group: Group) {
    const { field, title, options } = groups[group];
    const value = draft[field];
    const list = draft.customModels[group];
    const custom = list.find((item) => item.value === value);
    return (
      <div className="min-w-0 flex flex-col gap-2">
        <div className="flex items-center gap-3 min-h-8">
          <label htmlFor={field} className="mr-auto">{title}</label>
          <button
            type="button"
            className={action}
            onClick={() => {
              setError("");
              setEditor({ group, id: "", name: "" });
            }}
          >
            + Add
          </button>
        </div>
        <select
          id={field}
          title={value}
          size={6}
          className={
            selectStyle +
            " flex-1 min-h-[144px] !p-1 [&_option]:rounded-md [&_option]:px-3 [&_option]:py-1.5 [color-scheme:dark]"
          }
          value={value}
          onChange={(e) => changeModels(group, e.target.value)}
        >
          {modelOptions(options, list, value).map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
              {item.hint ? " · " + item.hint : ""}
            </option>
          ))}
        </select>
        <div className="flex items-center gap-2">
          <p className="truncate flex-1 text-[10px] text-zinc-400 select-text" title={value}>
            {group === "live" ? "Mode changes stop Live. Start again to apply." : value}
          </p>
          {custom && (
            <>
              <button
                type="button"
                className="text-xs text-sky-300"
                onClick={() =>
                  setEditor({
                    group,
                    original: value,
                    id: value,
                    name: custom.label === value ? "" : custom.label,
                  })
                }
              >
                Edit
              </button>
              <button
                type="button"
                className="text-xs text-red-300"
                onClick={() =>
                  changeModels(
                    group,
                    "gemini-3.5-flash-lite",
                    list.filter((item) => item.value !== value),
                  )
                }
              >
                Remove
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  const apiKeyLocked = pinStatus.hasPin && !pinStatus.unlocked;

  return (
    <div
      ref={containerRef}
      className="inline-block pointer-events-auto"
      onMouseEnter={() => window.electronAPI.setInteractiveMouseEvents()}
      onMouseLeave={() => {
        if (!visible) window.electronAPI.setIgnoreMouseEvents();
      }}
    >
      <button
        type="button"
        title="Settings (click to open/close)"
        aria-expanded={visible}
        className="w-5 h-5 flex items-center justify-center text-muted-foreground hover:text-foreground"
        onClick={(e) => {
          e.stopPropagation();
          if (visible) return close();
          setDraft(config);
          setTab("general");
          setEditor(null);
          setRecordingAction(null);
          setUnlockPin("");
          setNewPin("");
          setConfirmPin("");
          setCurrentPin("");
          setPinMessage("");
          setError("");
          setVisible(true);
          window.electronAPI.setInteractiveMouseEvents();
        }}
      >
        {trigger}
      </button>

      {visible && (
        <motion.div
          role="dialog"
          aria-label="Gemini settings"
          title=""
          className="absolute top-full left-0 mt-2 w-full max-w-[calc(100vw-16px)] h-[calc(100vh-80px)] overflow-auto z-[200] pointer-events-auto text-xs text-foreground bg-zinc-950/[0.98] border border-zinc-700 rounded-2xl shadow-xl p-5"
          initial={{ opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.12 }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <form onSubmit={submit} className="flex flex-col gap-3 h-full min-h-[440px]">
            <div className="flex justify-between items-center gap-3">
              <div className="flex items-center gap-2">
                <h3 className="font-normal mr-1">Gemini settings</h3>
                {!editor && (
                  <div className="flex items-center rounded-lg bg-zinc-900 border border-zinc-800 p-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        setRecordingAction(null);
                        setError("");
                        setPinMessage("");
                        setTab("general");
                      }}
                      className={`px-2.5 py-1 rounded-md text-[11px] transition-colors ${
                        tab === "general" ? "bg-zinc-700 text-white" : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      Models &amp; API
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setError("");
                        setPinMessage("");
                        setTab("hotkeys");
                      }}
                      className={`px-2.5 py-1 rounded-md text-[11px] transition-colors ${
                        tab === "hotkeys" ? "bg-zinc-700 text-white" : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      Hotkeys ({SHORTCUT_META.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRecordingAction(null);
                        setError("");
                        setPinMessage("");
                        refreshPinStatus();
                        setTab("pin");
                      }}
                      className={`flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] transition-colors ${
                        tab === "pin" ? "bg-zinc-700 text-white" : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {pinStatus.hasPin ? (
                        <Lock className={`h-3 w-3 ${pinStatus.locked ? "text-red-400" : "text-emerald-400"}`} />
                      ) : (
                        <Unlock className="h-3 w-3 text-zinc-400" />
                      )}
                      <span>PIN</span>
                    </button>
                  </div>
                )}
              </div>
              <span className="text-zinc-400 text-[10px] truncate">
                {tab === "hotkeys"
                  ? "Click a key to rebind · Esc cancels · Backspace resets"
                  : tab === "pin"
                    ? "6-digit API key PIN · 5 free tries, then progressive lockout"
                    : modeDescription(draft.liveModel)}
              </span>
            </div>

            {editor ? (
              <div className="space-y-6 flex-1 pt-4">
                <h4 className="font-normal">
                  {editor.original ? "Edit" : "Add"} {groups[editor.group].title.toLowerCase()}
                </h4>
                <label className="block">
                  Model ID
                  <Input
                    autoFocus
                    value={editor.id}
                    onChange={(e) => setEditor({ ...editor, id: e.target.value })}
                    placeholder="Paste the Gemini model ID"
                    spellCheck={false}
                    className="mt-1 h-10 text-xs select-text"
                  />
                </label>
                <label className="block">
                  Display name (optional)
                  <Input
                    maxLength={64}
                    value={editor.name}
                    onChange={(e) => setEditor({ ...editor, name: e.target.value })}
                    placeholder="Short name for the toolbar"
                    className="mt-1 h-10 text-xs select-text"
                  />
                </label>
                <p className="text-zinc-400">
                  Use a Gemini generateContent model with text output. Save settings to keep changes.
                </p>
              </div>
            ) : tab === "hotkeys" ? (
              <div className="flex-1 overflow-y-auto space-y-3 pr-1">
                {(["global", "window"] as const).map((group) => {
                  const items = SHORTCUT_META.filter((m) => m.group === group);
                  const counts = new Map<string, number>();
                  for (const m of SHORTCUT_META) {
                    const k = (shortcutsDraft[m.action] || "").toLowerCase();
                    counts.set(k, (counts.get(k) || 0) + 1);
                  }
                  return (
                    <div key={group} className="space-y-1.5">
                      <div className="text-[10px] uppercase tracking-wider text-zinc-400 font-medium">
                        {group === "global"
                          ? "Global (always active)"
                          : "Window (active when overlay is visible)"}
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        {items.map((item) => {
                          const val = shortcutsDraft[item.action] || item.defaultKey;
                          const isRecording = recordingAction === item.action;
                          const isDup = (counts.get(val.toLowerCase()) || 0) > 1;
                          return (
                            <div
                              key={item.action}
                              className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 bg-zinc-900/90 ${
                                isRecording
                                  ? "border-sky-400"
                                  : isDup
                                    ? "border-red-400/70"
                                    : "border-zinc-800"
                              }`}
                            >
                              <span className="text-[11px] text-zinc-200 truncate">
                                {item.label}
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  setError("");
                                  setRecordingAction(isRecording ? null : item.action);
                                }}
                                className={`px-2 py-1 rounded text-[11px] font-mono flex-shrink-0 border transition-colors ${
                                  isRecording
                                    ? "bg-sky-500/25 text-sky-200 border-sky-400 animate-pulse"
                                    : isDup
                                      ? "bg-red-500/20 text-red-200 border-red-400/60"
                                      : "bg-zinc-800 hover:bg-zinc-700 text-zinc-100 border-zinc-700"
                                }`}
                                title={
                                  isRecording
                                    ? "Press new key combination (Esc to cancel, Backspace to reset)"
                                    : `Current: ${val} — click to change`
                                }
                              >
                                {isRecording ? "Press keys…" : formatAccelerator(val)}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : tab === "pin" ? (
              <div className="flex-1 overflow-y-auto space-y-4 pr-1 pt-1">
                <div
                  className={`rounded-xl border px-3.5 py-2.5 flex items-center justify-between ${
                    pinStatus.locked
                      ? "bg-red-500/10 border-red-500/40 text-red-200"
                      : pinStatus.hasPin && pinStatus.unlocked
                        ? "bg-emerald-500/10 border-emerald-500/40 text-emerald-200"
                        : pinStatus.hasPin
                          ? "bg-amber-500/10 border-amber-500/40 text-amber-200"
                          : "bg-zinc-900 border-zinc-800 text-zinc-300"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    {pinStatus.hasPin && !pinStatus.unlocked ? (
                      <Lock className="h-4 w-4" />
                    ) : (
                      <Unlock className="h-4 w-4" />
                    )}
                    <span>
                      {pinStatus.locked
                        ? `Locked out — try again in ${formatTimer(pinStatus.remainingSeconds)}`
                        : !pinStatus.hasPin
                          ? "No PIN set — anyone with access can change the API key"
                          : pinStatus.unlocked
                            ? `API key unlocked (${formatTimer(pinStatus.unlockExpiresInSeconds)} left)`
                            : `API key protected${
                                pinStatus.failedAttempts > 0
                                  ? ` · ${pinStatus.attemptsBeforeLockout} free attempt${pinStatus.attemptsBeforeLockout === 1 ? "" : "s"} left`
                                  : ""
                              }`}
                    </span>
                  </div>
                  {pinStatus.hasPin && pinStatus.unlocked && (
                    <button
                      type="button"
                      className="text-xs px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-100"
                      onClick={async () => {
                        const res = await window.electronAPI.lockApiPin?.();
                        if (res?.status) setPinStatus(res.status);
                      }}
                    >
                      Lock now
                    </button>
                  )}
                </div>

                {!pinStatus.hasPin ? (
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 space-y-3">
                    <h4 className="font-medium text-zinc-100">Set a 6-digit PIN</h4>
                    <div className="grid grid-cols-2 gap-3">
                      <label className="block">
                        New 6-digit PIN
                        <Input
                          type="password"
                          inputMode="numeric"
                          maxLength={6}
                          value={newPin}
                          onChange={(e) => setNewPin(onlyDigits6(e.target.value))}
                          placeholder="••••••"
                          className="mt-1 h-9 text-xs font-mono tracking-widest select-text"
                        />
                      </label>
                      <label className="block">
                        Confirm PIN
                        <Input
                          type="password"
                          inputMode="numeric"
                          maxLength={6}
                          value={confirmPin}
                          onChange={(e) => setConfirmPin(onlyDigits6(e.target.value))}
                          placeholder="••••••"
                          className="mt-1 h-9 text-xs font-mono tracking-widest select-text"
                        />
                      </label>
                    </div>
                    <Button
                      type="button"
                      disabled={pinBusy || newPin.length !== 6 || confirmPin.length !== 6}
                      onClick={handleSetInitialPin}
                      className="h-8 px-4 text-xs"
                    >
                      Set 6-digit PIN
                    </Button>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5 space-y-2.5">
                      <h4 className="font-medium text-zinc-100">Unlock API key</h4>
                      <Input
                        type="password"
                        inputMode="numeric"
                        maxLength={6}
                        disabled={pinStatus.locked || pinBusy}
                        value={unlockPin}
                        onChange={(e) => setUnlockPin(onlyDigits6(e.target.value))}
                        placeholder={pinStatus.locked ? formatTimer(pinStatus.remainingSeconds) : "Enter 6-digit PIN"}
                        className="h-9 text-xs font-mono tracking-widest select-text"
                      />
                      <Button
                        type="button"
                        disabled={pinStatus.locked || pinBusy || unlockPin.length !== 6}
                        onClick={handleUnlockPin}
                        className="h-8 px-4 text-xs w-full"
                      >
                        {pinStatus.locked ? `Locked (${formatTimer(pinStatus.remainingSeconds)})` : "Unlock (2 min)"}
                      </Button>
                    </div>

                    <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5 space-y-2">
                      <h4 className="font-medium text-zinc-100">Change or remove PIN</h4>
                      <Input
                        type="password"
                        inputMode="numeric"
                        maxLength={6}
                        disabled={pinStatus.locked || pinBusy}
                        value={currentPin}
                        onChange={(e) => setCurrentPin(onlyDigits6(e.target.value))}
                        placeholder="Current 6-digit PIN"
                        className="h-8 text-xs font-mono tracking-widest select-text"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <Input
                          type="password"
                          inputMode="numeric"
                          maxLength={6}
                          disabled={pinStatus.locked || pinBusy}
                          value={newPin}
                          onChange={(e) => setNewPin(onlyDigits6(e.target.value))}
                          placeholder="New PIN"
                          className="h-8 text-xs font-mono tracking-widest select-text"
                        />
                        <Input
                          type="password"
                          inputMode="numeric"
                          maxLength={6}
                          disabled={pinStatus.locked || pinBusy}
                          value={confirmPin}
                          onChange={(e) => setConfirmPin(onlyDigits6(e.target.value))}
                          placeholder="Confirm"
                          className="h-8 text-xs font-mono tracking-widest select-text"
                        />
                      </div>
                      <div className="flex gap-2">
                        <Button
                          type="button"
                          disabled={pinStatus.locked || pinBusy || currentPin.length !== 6 || newPin.length !== 6 || confirmPin.length !== 6}
                          onClick={handleChangePin}
                          className="h-8 px-3 text-xs flex-1"
                        >
                          Change PIN
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          disabled={pinStatus.locked || pinBusy || currentPin.length !== 6}
                          onClick={handleRemovePin}
                          className="h-8 px-2.5 text-xs text-red-300 hover:text-red-200 hover:bg-red-500/10"
                        >
                          Remove
                        </Button>
                      </div>
                    </div>
                  </div>
                )}

                <p className="text-[11px] text-zinc-400">
                  Brute-force protection: hashed with scrypt + persistent disk counter (restarting Cass does not reset lockout).
                  Attempts 1–5 have no timer; then 6th: 1m, 7th: 5m, 8th: 15m, 9th: 1h, 10th: 3h, 11th+: 24h.
                </p>
              </div>
            ) : (
              <>
                <div className="flex gap-2 items-center">
                  <label htmlFor="apiKey" className="whitespace-nowrap">API key</label>
                  <Input
                    type="password"
                    id="apiKey"
                    value={draft.apiKey}
                    disabled={apiKeyLocked}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
                    placeholder="Enter Gemini API key"
                    className={`h-10 text-xs select-text flex-1 ${apiKeyLocked ? "opacity-60" : ""}`}
                  />
                  {pinStatus.hasPin && (
                    <button
                      type="button"
                      onClick={() => {
                        setError("");
                        setPinMessage("");
                        setTab("pin");
                      }}
                      className={`h-10 px-3 rounded-lg border text-xs flex items-center gap-1.5 whitespace-nowrap ${
                        pinStatus.locked
                          ? "bg-red-500/15 border-red-500/40 text-red-200"
                          : apiKeyLocked
                            ? "bg-amber-500/15 border-amber-500/40 text-amber-200 hover:bg-amber-500/25"
                            : "bg-emerald-500/15 border-emerald-500/40 text-emerald-200"
                      }`}
                    >
                      {apiKeyLocked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
                      <span>
                        {pinStatus.locked
                          ? formatTimer(pinStatus.remainingSeconds)
                          : apiKeyLocked
                            ? "Unlock"
                            : `Unlocked (${formatTimer(pinStatus.unlockExpiresInSeconds)})`}
                      </span>
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-4 flex-1 min-h-[216px]">
                  {modelPicker("ai")}
                  {modelPicker("live")}
                </div>
                <div className="grid grid-cols-4 gap-2.5">
                  <label>
                    Thinking level
                    <select
                      className={selectStyle + " mt-1"}
                      value={draft.thinkingLevel}
                      onChange={(e) => setDraft({ ...draft, thinkingLevel: e.target.value })}
                    >
                      {["minimal", "low", "medium", "high", "xhigh"].map((level) => (
                        <option key={level}>{level}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Max tokens
                    <select
                      className={selectStyle + " mt-1"}
                      value={draft.maxOutputTokens}
                      onChange={(e) =>
                        setDraft({ ...draft, maxOutputTokens: Number(e.target.value) })
                      }
                    >
                      {Array.from({ length: 16 }, (_, i) => (
                        <option key={i}>{(i + 1) * 500}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Live audio
                    <select
                      className={selectStyle + " mt-1"}
                      value={draft.liveAudioMode}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          liveAudioMode: e.target.value as Settings["liveAudioMode"],
                        })
                      }
                    >
                      <option value="system">System only</option>
                      <option value="mixed">System + mic</option>
                    </select>
                  </label>
                  <label title="VAD RMS silence threshold for Direct 3.8 Flash audio mode">
                    Silence gate
                    <select
                      className={selectStyle + " mt-1"}
                      value={draft.silenceThreshold}
                      onChange={(e) =>
                        setDraft({ ...draft, silenceThreshold: Number(e.target.value) })
                      }
                    >
                      <option value={0.004}>0.004 (Soft)</option>
                      <option value={0.008}>0.008 (Default)</option>
                      <option value={0.015}>0.015 (Noisy)</option>
                      <option value={0.025}>0.025 (Loud)</option>
                    </select>
                  </label>
                </div>
              </>
            )}

            {pinMessage && <p className="text-emerald-300 text-[11px]">{pinMessage}</p>}
            {error && <p role="alert" className="text-red-300 text-[11px]">{error}</p>}

            <div className="flex items-center gap-4 pt-3 border-t border-zinc-800">
              {!editor && tab === "hotkeys" ? (
                <button
                  type="button"
                  className="text-xs text-amber-300 hover:text-amber-200"
                  onClick={() => {
                    setRecordingAction(null);
                    setError("");
                    setShortcutsDraft({ ...DEFAULT_SHORTCUTS });
                  }}
                >
                  Reset defaults
                </button>
              ) : !editor && tab === "general" ? (
                <button
                  type="button"
                  className="text-red-300"
                  onClick={() => window.electronAPI.quitApplication()}
                >
                  Quit App
                </button>
              ) : null}
              <Button
                type="button"
                className="ml-auto h-10 px-6 text-xs font-normal"
                variant="ghost"
                onClick={() => {
                  setError("");
                  setPinMessage("");
                  setRecordingAction(null);
                  editor ? setEditor(null) : close();
                }}
              >
                {tab === "pin" ? "Close" : "Cancel"}
              </Button>
              {tab !== "pin" && (
                <Button type="submit" className="h-10 px-6 text-xs font-normal" disabled={saving}>
                  {editor
                    ? editor.original
                      ? "Apply changes"
                      : "Add model"
                    : saving
                      ? "Saving…"
                      : tab === "hotkeys"
                        ? "Save hotkeys"
                        : "Save settings"}
                </Button>
              )}
            </div>
          </form>
        </motion.div>
      )}
    </div>
  );
}
