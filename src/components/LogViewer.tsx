import { useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";

export interface AppLogEntry {
  id: number;
  timestamp: string;
  level: "info" | "warn" | "error" | "api";
  source: string;
  message: string;
}

interface PermissionState {
  mic: string;
  screen: string;
}

interface LiveSignalState {
  isLiveAudioActive: boolean;
  isConnected: boolean;
  micActive?: boolean;
  sysActive?: boolean;
  micPeak?: number;
  sysPeak?: number;
  micNonZero?: number;
  sysNonZero?: number;
  sysSamples?: number;
  micSamples?: number;
}

type LogFilter = "all" | "error" | "api";

interface LogViewerProps {
  onClearUnreadErrors?: () => void;
}

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

function badgeClass(status: string): string {
  if (status === "granted" || status === "signal") {
    return "bg-emerald-500/20 text-emerald-300 border-emerald-500/30";
  }
  if (status === "denied") {
    return "bg-red-500/20 text-red-300 border-red-500/30";
  }
  if (status === "silent" || status === "not-determined" || status === "connecting") {
    return "bg-amber-500/20 text-amber-300 border-amber-500/30";
  }
  return "bg-muted/50 text-muted-foreground border-border/50";
}

export default function LogViewer({ onClearUnreadErrors }: LogViewerProps) {
  const [entries, setEntries] = useState<AppLogEntry[]>([]);
  const [filter, setFilter] = useState<LogFilter>("all");
  const [perms, setPerms] = useState<PermissionState>({
    mic: "unknown",
    screen: "unknown",
  });
  const [live, setLive] = useState<LiveSignalState>({
    isLiveAudioActive: false,
    isConnected: false,
  });
  const bottomRef = useRef<HTMLDivElement>(null);

  const refreshStatus = async () => {
    const api = window.electronAPI as any;
    try {
      const p = await api.getPermissionStatus?.();
      if (p) setPerms({ mic: p.mic || "unknown", screen: p.screen || "unknown" });
      const l = await api.getLiveStatus?.();
      if (l) setLive(l);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    onClearUnreadErrors?.();
    const api = window.electronAPI as any;
    let mounted = true;

    refreshStatus();

    const loadInitial = async () => {
      try {
        const res = await api.getAppLogs?.();
        if (mounted && res?.success && Array.isArray(res.logs)) {
          setEntries(res.logs);
        }
      } catch (e) {
        console.error("Failed to load app logs:", e);
      }
    };
    loadInitial();

    const cleanupLog = api.onAppLogEntry?.((entry: AppLogEntry) => {
      setEntries((prev) => {
        const next = [...prev, entry];
        return next.length > 250 ? next.slice(next.length - 250) : next;
      });
      if (entry.level === "error") {
        onClearUnreadErrors?.();
      }
    });

    const cleanupLive = api.onLiveStatusChanged?.((status: any) => {
      if (mounted && status) setLive(status);
    });

    return () => {
      mounted = false;
      cleanupLog?.();
      cleanupLive?.();
    };
  }, [onClearUnreadErrors]);

  const filteredEntries = useMemo(() => {
    if (filter === "error") {
      return entries.filter((e) => e.level === "error" || e.level === "warn");
    }
    if (filter === "api") {
      return entries.filter(
        (e) =>
          e.level === "api" ||
          e.source === "Live API" ||
          e.source === "API" ||
          e.source === "Audio",
      );
    }
    return entries;
  }, [entries, filter]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "auto" });
  }, [filteredEntries.length]);

  const handleClear = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    await (window.electronAPI as any).clearAppLogs?.();
    setEntries([]);
    onClearUnreadErrors?.();
  };

  const openPrivacy = (
    e: React.MouseEvent,
    pane: "microphone" | "screen" | "audio",
  ) => {
    e.stopPropagation();
    (window.electronAPI as any).openPrivacySettings?.(pane);
  };

  const errorCount = useMemo(
    () => entries.filter((e) => e.level === "error").length,
    [entries],
  );

  // Derive System Audio status from active Core Audio Tap stream
  const sysState = !live.isLiveAudioActive
    ? { key: "idle", label: "Idle (start Live)" }
    : !live.sysActive
      ? { key: "idle", label: "Off" }
      : (live.sysNonZero || 0) > 0
        ? {
            key: "signal",
            label: `Active (peak ${Math.round((live.sysPeak || 0) * 100)}%)`,
          }
        : {
            key: "silent",
            label:
              (live.sysSamples || 0) > 0
                ? "Silent (play audio or check permission)"
                : "Starting...",
          };

  const micLiveLabel =
    live.isLiveAudioActive && live.micActive
      ? (live.micNonZero || 0) > 0
        ? ` • peak ${Math.round((live.micPeak || 0) * 100)}%`
        : " • silent"
      : "";

  return (
    <div className="flex flex-col h-full min-h-[220px] max-h-[460px]">
      {/* Live Mic / System Audio / Screen Permission Status */}
      <div className="flex flex-wrap items-center gap-1.5 pb-2 mb-2 border-b border-border/50">
        <button
          type="button"
          onClick={(e) => openPrivacy(e, "microphone")}
          className={`px-2 py-0.5 rounded border text-[10px] font-medium cursor-pointer ${badgeClass(perms.mic)}`}
          title="Click to open macOS Microphone Privacy Settings"
        >
          Mic: {perms.mic}
          {micLiveLabel}
        </button>

        <button
          type="button"
          onClick={(e) => openPrivacy(e, "audio")}
          className={`px-2 py-0.5 rounded border text-[10px] font-medium cursor-pointer ${badgeClass(sysState.key)}`}
          title="Click to open macOS System Audio Privacy Settings"
        >
          System Audio: {sysState.label}
        </button>

        <button
          type="button"
          onClick={(e) => openPrivacy(e, "screen")}
          className={`px-2 py-0.5 rounded border text-[10px] font-medium cursor-pointer ${badgeClass(perms.screen)}`}
          title="Click to open macOS Screen Recording Privacy Settings"
        >
          Screen: {perms.screen}
        </button>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            refreshStatus();
          }}
          className="ml-auto flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-muted-foreground hover:text-foreground bg-muted/30 hover:bg-muted/60 border-0 cursor-pointer"
          title="Refresh permission status"
        >
          <RefreshCw className="h-2.5 w-2.5" />
        </button>
      </div>

      {/* Filter toolbar */}
      <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-border/50">
        <div className="flex items-center gap-1.5">
          {(
            [
              { id: "all", label: `All (${entries.length})` },
              { id: "error", label: `Errors (${errorCount})` },
              { id: "api", label: "API & Audio" },
            ] as Array<{ id: LogFilter; label: string }>
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setFilter(item.id);
              }}
              className={`px-2 py-0.5 rounded text-[10px] font-medium transition-colors border-0 cursor-pointer ${
                filter === item.id
                  ? item.id === "error"
                    ? "bg-red-500/30 text-red-200"
                    : "bg-primary/40 text-foreground"
                  : "bg-muted/40 text-muted-foreground hover:text-foreground"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={handleClear}
          className="flex items-center gap-1 px-2 py-0.5 rounded text-[10px] text-muted-foreground hover:text-foreground bg-muted/30 hover:bg-muted/60 border-0 cursor-pointer"
          title="Clear logs"
        >
          <Trash2 className="h-3 w-3" />
          Clear
        </button>
      </div>

      {/* Log stream */}
      <div className="flex-1 overflow-y-auto font-mono text-[11px] leading-relaxed space-y-1 pr-1 select-text">
        {filteredEntries.length === 0 ? (
          <div className="text-muted-foreground italic py-4 text-center">
            No {filter === "all" ? "" : `${filter} `}logs yet. API calls,
            Gemini Live status, audio events, and errors appear here live.
          </div>
        ) : (
          filteredEntries.map((entry) => (
            <div
              key={entry.id}
              className={`flex items-start gap-2 rounded px-1.5 py-0.5 break-words ${
                entry.level === "error"
                  ? "bg-red-500/15 text-red-300"
                  : entry.level === "warn"
                    ? "bg-amber-500/10 text-amber-300"
                    : entry.level === "api"
                      ? "text-sky-300"
                      : "text-foreground/80"
              }`}
            >
              <span className="text-muted-foreground/70 flex-shrink-0 text-[10px] pt-[1px]">
                {formatTime(entry.timestamp)}
              </span>
              <span
                className={`flex-shrink-0 text-[9px] uppercase font-semibold px-1 py-0.5 rounded leading-none mt-[2px] ${
                  entry.level === "error"
                    ? "bg-red-500/30 text-red-200"
                    : entry.level === "warn"
                      ? "bg-amber-500/25 text-amber-200"
                      : entry.level === "api"
                        ? "bg-sky-500/20 text-sky-200"
                        : "bg-muted/60 text-muted-foreground"
                }`}
              >
                {entry.source}
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                {entry.message}
              </span>
            </div>
          ))
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
