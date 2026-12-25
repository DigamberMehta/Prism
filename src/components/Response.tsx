import { useEffect, useRef, useState } from "react";

// Assuming these imports are correct relative to your project structure
import Commands from "@/components/Commands";
import FollowUp from "@/components/FollowUp";
import LogViewer from "@/components/LogViewer";
import NotesPanel from "@/components/NotesPanel";
import { Send, ArrowDown, Minimize2, Maximize2, X, StickyNote, Clock } from "lucide-react";
import {
  MarkdownSection,
  TURN_SEPARATOR,
  splitAnswerTurns,
} from "@/components/shared/MarkdownSection";
import { DEFAULT_SHORTCUTS, ShortcutMap, formatAccelerator } from "@/components/shared/hotkeys";
import { Screenshot } from "@/types";
import { fetchScreenshots } from "@/utils/screenshots";
import { useQueryClient } from "@tanstack/react-query";

interface TaskResponseData {
  response: string;
  isFollowUp?: boolean;
}

export interface ResponseProps {
  setView: (view: "initial" | "response" | "followup") => void;
  activeTab: "response" | "notes" | "recent" | "logs";
  setActiveTab: (tab: "response" | "notes" | "recent" | "logs") => void;
  onToggleLogs: () => void;
  onToggleNotes: () => void;
  onToggleResponse: () => void;
  onClosePanel: () => void;
  unreadErrors: number;
  onClearUnreadErrors: () => void;
  clickThrough: boolean;
  onToggleClickThrough: () => void;
}

export default function Response({
  setView,
  activeTab,
  setActiveTab,
  onToggleLogs,
  onToggleNotes,
  onToggleResponse,
  onClosePanel,
  unreadErrors,
  onClearUnreadErrors,
  clickThrough,
  onToggleClickThrough,
}: ResponseProps) {
  const queryClient = useQueryClient();
  const [showFollowUpView, setShowFollowUpView] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const didNudgeForTurnRef = useRef<boolean>(false);
  const [followUpProcessing, setFollowUpProcessing] = useState(false);
  const [responseData, setResponseData] = useState<string | null>(null);
  const [streamedResponse, setStreamedResponse] = useState<string>("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [isRequestPending, setIsRequestPending] = useState(false);
  const [followUpText, setFollowUpText] = useState("");
  const [keepPreviousOnFollowUp, setKeepPreviousOnFollowUp] = useState<boolean>(
    () => {
      try {
        const saved = localStorage.getItem("cass-keep-previous-followup");
        return saved === null ? true : saved === "true";
      } catch {
        return true;
      }
    },
  );
  const [fontSizePx, setFontSizePx] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("cass-font-size-px"));
      return saved >= 10 && saved <= 18 ? saved : 12;
    } catch {
      return 12;
    }
  });
  const [miniMode, setMiniMode] = useState<boolean>(false);
  const [lastTranscript, setLastTranscript] = useState<string>("");
  const [hasNewBelow, setHasNewBelow] = useState<boolean>(false);
  const [hotkeys, setHotkeys] = useState<ShortcutMap>(DEFAULT_SHORTCUTS);
  const isNearBottomRef = useRef<boolean>(true);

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
  const streamedResponseRef = useRef<string>("");
  const isStreamingRef = useRef<boolean>(false);
  const responseDataRef = useRef<string | null>(null);
  const activePrefixRef = useRef<string>("");
  const keepPreviousRef = useRef<boolean>(keepPreviousOnFollowUp);
  keepPreviousRef.current = keepPreviousOnFollowUp;
  const pendingFollowUpQuestionRef = useRef<string | null>(null);
  const activeTabRef = useRef<"response" | "notes" | "recent" | "logs">(
    activeTab,
  );
  activeTabRef.current = activeTab;
  const [isTooltipVisible, setIsTooltipVisible] = useState(false);
  const [tooltipHeight, setTooltipHeight] = useState(0);
  const [isResetting, setIsResetting] = useState(false);
  const [extraScreenshots, setExtraScreenshots] = useState<Screenshot[]>([]);

  useEffect(() => {
    const updateDimensions = () => {
      if (contentRef.current) {
        let contentHeight = contentRef.current.scrollHeight;
        const contentWidth = contentRef.current.scrollWidth;
        if (isTooltipVisible) {
          contentHeight += tooltipHeight;
        }
        // Note: With the new scrollable layout, `scrollHeight` will represent
        // the height of the visible area, not the full content.
        // The window will no longer expand indefinitely with the content.
        window.electronAPI.updateContentDimensions({
          width: contentWidth,
          height: contentHeight,
        });
      }
    };

    const resizeObserver = new ResizeObserver(updateDimensions);
    if (contentRef.current) {
      resizeObserver.observe(contentRef.current);
    }
    updateDimensions();

    const cleanupFunctions = [
      window.electronAPI.onScreenshotTaken(async () => {
        try {
          const screenshots = await fetchScreenshots();
          setExtraScreenshots(screenshots);
        } catch (error) {
          console.error("Error loading extra screenshots:", error);
        }
      }),
      window.electronAPI.onResetView(() => {
        setIsResetting(true);
        queryClient.removeQueries({ queryKey: ["task_response"] });
        queryClient.removeQueries({ queryKey: ["new_response"] });
        setExtraScreenshots([]);
        setShowFollowUpView(false);
        setFollowUpProcessing(false);
        responseDataRef.current = null;
        activePrefixRef.current = "";
        pendingFollowUpQuestionRef.current = null;
        setResponseData(null);
        streamedResponseRef.current = "";
        isStreamingRef.current = false;
        didNudgeForTurnRef.current = false;
        setStreamedResponse("");
        setIsStreaming(false);
        setIsRequestPending(false);
        setFollowUpText("");
        setLastTranscript("");
        setHasNewBelow(false);
        setTimeout(() => setIsResetting(false), 0);
      }),
      window.electronAPI.onResponseStart(() => {
        const pendingQ = pendingFollowUpQuestionRef.current;
        const rawExisting = (
          streamedResponseRef.current ||
          responseDataRef.current ||
          ""
        ).trim();
        // Close any unclosed ``` fence (e.g. from an interrupted turn) so the next
        // response's markdown is never swallowed inside the previous code block.
        const fenceCount = (rawExisting.match(/```/g) || []).length;
        const existing =
          fenceCount % 2 === 1 ? `${rawExisting}\n\`\`\`` : rawExisting;

        if (keepPreviousRef.current && existing && pendingQ) {
          const prefix = `${existing}${TURN_SEPARATOR}**Follow-up:** ${pendingQ}\n\n`;
          activePrefixRef.current = prefix;
          streamedResponseRef.current = prefix;
          setStreamedResponse(prefix);
          setIsStreaming(true);
          isStreamingRef.current = true;
        } else if (keepPreviousRef.current && existing && !pendingQ) {
          // New screenshot/voice turn while Keep is ON: preserve prior answers too
          const prefix = `${existing}${TURN_SEPARATOR}`;
          activePrefixRef.current = prefix;
          streamedResponseRef.current = prefix;
          setStreamedResponse(prefix);
          setIsStreaming(true);
          isStreamingRef.current = true;
        } else {
          activePrefixRef.current = "";
          responseDataRef.current = null;
          setResponseData(null);
          streamedResponseRef.current = "";
          isStreamingRef.current = false;
          setStreamedResponse("");
          setIsStreaming(false);
        }
        pendingFollowUpQuestionRef.current = null;
        didNudgeForTurnRef.current = false;
        setIsRequestPending(true);
      }),
      window.electronAPI.onResponseError((error: string) => {
        const cachedResponse = queryClient.getQueryData<TaskResponseData>([
          "task_response",
        ]);
        if (!cachedResponse && activeTabRef.current === "response") {
          setView("initial");
        }
        const fallback = cachedResponse?.response || null;
        responseDataRef.current = fallback;
        activePrefixRef.current = "";
        pendingFollowUpQuestionRef.current = null;
        setResponseData(fallback);
        isStreamingRef.current = false;
        setIsStreaming(false);
        setIsRequestPending(false);
        console.error("Processing error:", error);
      }),
      window.electronAPI.onResponseSuccess((rawData: any) => {
        const responseText =
          typeof rawData === "string" ? rawData : rawData?.response || "";
        const prefix = activePrefixRef.current;
        const currentStream = streamedResponseRef.current;
        const currentlyStreaming = isStreamingRef.current;

        if (!responseText && !currentlyStreaming) {
          isStreamingRef.current = true;
          streamedResponseRef.current = prefix;
          setIsStreaming(true);
          setStreamedResponse(prefix);
          setIsRequestPending(true);
          return;
        }

        const combined = responseText ? `${prefix}${responseText}` : currentStream;
        const finalText = combined || currentStream;
        setIsRequestPending(false);
        activePrefixRef.current = "";
        responseDataRef.current = finalText || null;
        streamedResponseRef.current = finalText || "";
        if (currentlyStreaming) {
          isStreamingRef.current = false;
          setIsStreaming(false);
          setResponseData(finalText);
        } else {
          setResponseData(finalText);
        }

        if (!finalText) {
          console.warn("Received empty response data");
          return;
        }

        if (!didNudgeForTurnRef.current && activeTabRef.current === "response") {
          requestAnimationFrame(() => {
            const el = scrollContainerRef.current;
            if (el && !didNudgeForTurnRef.current && el.scrollHeight > el.clientHeight) {
              didNudgeForTurnRef.current = true;
              el.scrollBy({ top: 96, behavior: "smooth" });
            }
          });
        }

        console.log("Received response:", finalText);

        const taskResponseData = {
          response: finalText,
        };
        queryClient.setQueryData(["task_response"], taskResponseData);

        (async () => {
          try {
            const screenshots = await fetchScreenshots();
            setExtraScreenshots(screenshots);
          } catch (error) {
            console.error("Error loading extra screenshots:", error);
            setExtraScreenshots([]);
          }
        })();
      }),
      window.electronAPI.onResponseChunk((data: { response: string }) => {
        const combined = `${activePrefixRef.current}${data.response}`;
        streamedResponseRef.current = combined;
        isStreamingRef.current = true;
        setIsRequestPending(false);
        setStreamedResponse(combined);
        setIsStreaming(true);

        // Nudge scroll down ONCE (~4-5 lines / 96px) when a new response starts
        // overflowing so the user sees it arrived without continuously chasing text.
        if (!didNudgeForTurnRef.current && activeTabRef.current === "response") {
          requestAnimationFrame(() => {
            const el = scrollContainerRef.current;
            if (el && !didNudgeForTurnRef.current && el.scrollHeight > el.clientHeight) {
              didNudgeForTurnRef.current = true;
              el.scrollBy({ top: 96, behavior: "smooth" });
              setHasNewBelow(
                el.scrollHeight - el.scrollTop - el.clientHeight > 80,
              );
            }
          });
        }
      }),
      ((window.electronAPI as any).onLiveInputTranscript?.(
        (data: { text: string; timestamp: number }) => {
          const clean = (data?.text || "").trim();
          if (!clean) return;
          // Ignore tiny 1-word filler noise unless it's the only thing heard
          setLastTranscript((prev) => {
            if (clean.length < 4 && prev.length > 15) return prev;
            return clean;
          });
        },
      ) || (() => {})),
      window.electronAPI.onFollowUpStart(() => {
        console.log("[Response] Follow up process starting");
        setFollowUpProcessing(true);
        setShowFollowUpView(true);
        queryClient.setQueryData(["followup_response"], null);
      }),
      window.electronAPI.onFollowUpSuccess((data: TaskResponseData) => {
        console.log("[Response] Follow up success received");
        queryClient.setQueryData(["followup_response"], data);
        setFollowUpProcessing(false);
        queryClient.setQueryData(["task_response"], {
          ...data,
          isFollowUp: true,
        });
        setResponseData(data.response);
        setShowFollowUpView(false);
      }),
      window.electronAPI.onFollowUpError((error: string) => {
        console.error("[Response] Follow up error:", error);
        setFollowUpProcessing(false);
        setShowFollowUpView(false);
      }),
    ];

    return () => {
      resizeObserver.disconnect();
      cleanupFunctions.forEach((cleanup) => cleanup());
    };
  }, [isTooltipVisible, tooltipHeight, queryClient, setView]);

  useEffect(() => {
    const cachedResponse = queryClient.getQueryData<TaskResponseData>([
      "task_response",
    ]);
    setResponseData(cachedResponse?.response || null);

    const unsubscribe = queryClient.getQueryCache().subscribe((event: any) => {
      if (event?.query.queryKey[0] === "task_response") {
        const response = queryClient.getQueryData<TaskResponseData>([
          "task_response",
        ]);
        setResponseData(response?.response ?? null);
      }
    });
    return () => unsubscribe();
  }, [queryClient]);

  const handleTooltipVisibilityChange = (visible: boolean, height: number) => {
    setIsTooltipVisible(visible);
    setTooltipHeight(height);
  };

  // Add handlers for mouse events to enable scrolling (disabled when click-through lock is ON)
  const handleContentMouseEnter = () => {
    if (clickThrough) {
      window.electronAPI.setIgnoreMouseEvents();
      return;
    }
    window.electronAPI.setInteractiveMouseEvents();
  };

  const handleContentMouseLeave = () => {
    window.electronAPI.setIgnoreMouseEvents();
  };

  const displayContent = isStreaming ? streamedResponse : responseData;
  // Show the 3 loading dots ONLY while a real request is waiting for the first token
  const isLoading = isRequestPending && !displayContent;

  // Report response panel rect to main process for reliable hover/click over bg text areas.
  // When click-through lock is ON, report null so clicks pass straight through the panel.
  useEffect(() => {
    const api = window.electronAPI as any;
    if (!api?.reportHitRegion) return;
    if (clickThrough || showFollowUpView) {
      api.reportHitRegion({ kind: "panel", rect: null });
      return;
    }
    const report = () => {
      const el = panelRef.current;
      if (!el) {
        api.reportHitRegion({ kind: "panel", rect: null });
        return;
      }
      const r = el.getBoundingClientRect();
      api.reportHitRegion({
        kind: "panel",
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      });
    };
    report();
    const ro = new ResizeObserver(report);
    if (panelRef.current) ro.observe(panelRef.current);
    window.addEventListener("resize", report);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", report);
      api.reportHitRegion({ kind: "panel", rect: null });
    };
  }, [clickThrough, showFollowUpView, activeTab, displayContent, miniMode]);

  const toggleKeepPrevious = () => {
    setKeepPreviousOnFollowUp((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("cass-keep-previous-followup", String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const adjustFontSize = (delta: number) => {
    setFontSizePx((prev) => {
      const next = Math.max(10, Math.min(18, prev + delta));
      try {
        localStorage.setItem("cass-font-size-px", String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const QUICK_ACTIONS = [
    { label: "Simpler", prompt: "Explain your previous answer more simply in plain spoken English (2-4 short sentences + 1 simple analogy/example)." },
    { label: "Example", prompt: "Give a concrete, realistic example (or short code/scenario) illustrating your previous answer." },
    { label: "Dry Run", prompt: "Trace a small step-by-step dry run of the optimal solution showing variable/data-structure state at every step." },
    { label: "Complexity", prompt: "Give the exact time and space complexity of the previous solution and explain why in 2-3 lines." },
    { label: "Optimize", prompt: "Can we optimize the previous approach further in time or space? Explain the bottleneck and improved solution." },
  ];

  const sendFollowUpQuestion = async (rawQuestion: string) => {
    const q = rawQuestion.trim();
    if (!q || isRequestPending) return;
    setActiveTab("response");
    setMiniMode(false);
    pendingFollowUpQuestionRef.current = q;
    setIsRequestPending(true);
    try {
      const res = await (window.electronAPI as any).askFollowUpText({
        question: q,
        previousResponse: displayContent || undefined,
      });
      if (!res?.success) {
        pendingFollowUpQuestionRef.current = null;
        setIsRequestPending(false);
        console.error("Follow-up text error:", res?.error);
      }
    } catch (err) {
      pendingFollowUpQuestionRef.current = null;
      setIsRequestPending(false);
      console.error("Follow-up submit exception:", err);
    }
  };

  const handleFollowUpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const q = followUpText.trim();
    if (!q || isRequestPending) return;
    setFollowUpText("");
    await sendFollowUpQuestion(q);
  };

  const answerSections =
    displayContent && !miniMode ? splitAnswerTurns(displayContent) : [];

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distFromBottom <= 80;
    isNearBottomRef.current = nearBottom;
    if (nearBottom) setHasNewBelow(false);
  };

  const jumpToLatest = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setHasNewBelow(false);
  };

  const jumpToSection = (idx: number) => {
    const target = document.getElementById(`cass-q-${idx}`);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  return (
    <>
      {!isResetting && showFollowUpView ? (
        <FollowUp
          isProcessing={followUpProcessing}
          setIsProcessing={setFollowUpProcessing}
        />
      ) : (
        <div
          ref={contentRef}
          className="relative flex flex-col max-h-[600px] space-y-3 px-4 py-3"
        >
          <div className="relative z-10 flex-shrink-0">
            <Commands
              onTooltipVisibilityChange={handleTooltipVisibilityChange}
              view="response"
              isLoading={isLoading}
              onToggleLogs={onToggleLogs}
              onToggleNotes={onToggleNotes}
              onToggleResponse={onToggleResponse}
              isResponseOpen={activeTab === "response"}
              isNotesOpen={activeTab === "notes" || activeTab === "recent"}
              unreadErrors={unreadErrors}
              isLogsOpen={activeTab === "logs"}
              clickThrough={clickThrough}
              onToggleClickThrough={onToggleClickThrough}
            />
          </div>

          <div
            ref={panelRef}
            className={`w-full text-xs text-foreground rounded-md bg-background/80 backdrop-blur-md flex-1 overflow-hidden flex flex-col min-h-0 ${
              clickThrough ? "pointer-events-none opacity-85" : ""
            }`}
            onMouseEnter={handleContentMouseEnter}
            onMouseLeave={handleContentMouseLeave}
          >
            {/* Response / Notes / Recent / Logs tabs */}
            <div className="flex items-center gap-1 px-3 pt-2 pb-1 border-b border-border/50 flex-shrink-0 select-none">
              <button
                type="button"
                onClick={() => setActiveTab("response")}
                className={`px-2 py-1 rounded-t text-[11px] font-medium transition-colors border-0 cursor-pointer ${
                  activeTab === "response"
                    ? "bg-muted/70 text-foreground"
                    : "bg-transparent text-muted-foreground hover:text-foreground"
                }`}
              >
                AI Response
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("notes")}
                className={`flex items-center gap-1 px-2 py-1 rounded-t text-[11px] font-medium transition-colors border-0 cursor-pointer ${
                  activeTab === "notes"
                    ? "bg-amber-500/20 text-amber-100"
                    : "bg-transparent text-muted-foreground hover:text-foreground"
                }`}
              >
                <StickyNote
                  className={`h-3 w-3 ${activeTab === "notes" ? "text-amber-300" : ""}`}
                />
                <span>Notes</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("recent")}
                className={`flex items-center gap-1 px-2 py-1 rounded-t text-[11px] font-medium transition-colors border-0 cursor-pointer ${
                  activeTab === "recent"
                    ? "bg-sky-500/20 text-sky-100"
                    : "bg-transparent text-muted-foreground hover:text-foreground"
                }`}
                title="Recently viewed notes"
              >
                <Clock
                  className={`h-3 w-3 ${activeTab === "recent" ? "text-sky-300" : ""}`}
                />
                <span>Recent</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab("logs");
                  onClearUnreadErrors();
                }}
                className={`flex items-center gap-1.5 px-2 py-1 rounded-t text-[11px] font-medium transition-colors border-0 cursor-pointer ${
                  activeTab === "logs"
                    ? "bg-muted/70 text-foreground"
                    : "bg-transparent text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>Logs</span>
                {unreadErrors > 0 && activeTab !== "logs" && (
                  <span className="bg-red-500 text-white text-[9px] font-bold px-1.5 py-0.5 rounded-full leading-none">
                    {unreadErrors}
                  </span>
                )}
              </button>

              <div className="ml-auto flex items-center gap-1">
                {(activeTab === "response" || activeTab === "notes") && (
                  <>
                    <button
                      type="button"
                      onClick={() => adjustFontSize(-1)}
                      className="px-1.5 py-0.5 rounded bg-muted/40 hover:bg-muted text-[10px] text-foreground/85 border-0"
                      title="Decrease font size"
                    >
                      A−
                    </button>
                    <button
                      type="button"
                      onClick={() => adjustFontSize(1)}
                      className="px-1.5 py-0.5 rounded bg-muted/40 hover:bg-muted text-[10px] text-foreground/85 border-0"
                      title="Increase font size"
                    >
                      A+
                    </button>
                  </>
                )}
                {activeTab === "response" && (
                  <button
                    type="button"
                    onClick={() => setMiniMode((v) => !v)}
                    className={`flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium border transition-colors ${
                      miniMode
                        ? "bg-sky-500/20 text-sky-200 border-sky-400/40"
                        : "bg-muted/40 hover:bg-muted text-foreground/85 border-transparent"
                    }`}
                    title={
                      miniMode
                        ? "Mini Card ON: showing only opening spoken paragraph. Click to expand."
                        : "Switch to Stealth Mini Card (opening spoken paragraph only)"
                    }
                  >
                    {miniMode ? (
                      <>
                        <Maximize2 className="h-2.5 w-2.5" />
                        <span>Full</span>
                      </>
                    ) : (
                      <>
                        <Minimize2 className="h-2.5 w-2.5" />
                        <span>Mini</span>
                      </>
                    )}
                  </button>
                )}
                {activeTab === "logs" && (
                  <span className="text-[10px] text-muted-foreground/70 pl-1">
                    {formatAccelerator(hotkeys.toggleLogs)}
                  </span>
                )}
                <button
                  type="button"
                  onClick={onClosePanel}
                  className="ml-0.5 p-0.5 rounded bg-transparent hover:bg-muted/70 text-muted-foreground hover:text-foreground border-0"
                  title="Close panel (keeps your last answer and notes saved)"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* Live interviewer transcript strip */}
            {activeTab === "response" && lastTranscript && (
              <div className="px-3 py-1 bg-sky-500/10 border-b border-sky-400/20 flex items-center gap-1.5 flex-shrink-0">
                <span className="text-[9px] font-semibold uppercase tracking-wide text-sky-300 flex-shrink-0">
                  Heard
                </span>
                <span className="text-[10px] text-foreground/90 truncate flex-1">
                  “{lastTranscript}”
                </span>
                <button
                  type="button"
                  onClick={() => setLastTranscript("")}
                  className="text-[10px] text-muted-foreground hover:text-foreground border-0 bg-transparent px-1"
                  title="Clear transcript line"
                >
                  ×
                </button>
              </div>
            )}

            {/* Q1 | Q2 | Q3 Answer History Switcher when Keep has multiple turns */}
            {activeTab === "response" && answerSections.length > 1 && (
              <div className="px-3 py-1 border-b border-border/40 flex items-center gap-1 overflow-x-auto flex-shrink-0 select-none">
                <span className="text-[9px] text-muted-foreground flex-shrink-0 mr-0.5">
                  Jump:
                </span>
                {answerSections.map((_, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => jumpToSection(idx)}
                    className={`px-1.5 py-0.5 rounded text-[9px] font-medium border-0 flex-shrink-0 ${
                      idx === answerSections.length - 1
                        ? "bg-emerald-500/20 text-emerald-200"
                        : "bg-muted/50 hover:bg-muted text-foreground/80"
                    }`}
                    title={`Jump to answer Q${idx + 1}`}
                  >
                    Q{idx + 1}
                  </button>
                ))}
              </div>
            )}

            {activeTab === "notes" || activeTab === "recent" ? (
              <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
                <NotesPanel
                  section={activeTab}
                  onSwitchSection={(next) => setActiveTab(next)}
                  fontSizePx={fontSizePx}
                />
              </div>
            ) : (
              <div className="relative flex-1 min-h-0 flex flex-col">
                <div
                  ref={scrollContainerRef}
                  onScroll={handleScroll}
                  className="rounded-lg px-4 py-3 space-y-4 max-w-full flex-1 overflow-y-auto min-h-0 select-text"
                >
                  {activeTab === "logs" ? (
                    <LogViewer onClearUnreadErrors={onClearUnreadErrors} />
                  ) : displayContent || isLoading ? (
                    miniMode || answerSections.length <= 1 ? (
                      <MarkdownSection
                        content={displayContent}
                        isLoading={isLoading}
                        fontSizePx={fontSizePx}
                        miniMode={miniMode}
                      />
                    ) : (
                      <div className="space-y-3">
                        {answerSections.map((section, idx) => (
                          <div
                            key={idx}
                            id={`cass-q-${idx}`}
                            className={
                              idx > 0 ? "pt-3 border-t border-border/60" : ""
                            }
                          >
                            <div className="text-[9px] font-semibold uppercase tracking-wide text-muted-foreground/80 mb-1 select-none">
                              Q{idx + 1}
                            </div>
                            <MarkdownSection
                              content={section}
                              isLoading={false}
                              fontSizePx={fontSizePx}
                              miniMode={false}
                            />
                          </div>
                        ))}
                      </div>
                    )
                  ) : (
                    <div className="text-muted-foreground italic py-3">
                      No AI response yet. Press {formatAccelerator(hotkeys.toggleLiveAudio)} to start Live audio,{" "}
                      {formatAccelerator(hotkeys.screenshot)} to ask with a screenshot, or type a question below.
                    </div>
                  )}
                </div>

                {activeTab === "response" && hasNewBelow && !miniMode && (
                  <button
                    type="button"
                    onClick={jumpToLatest}
                    className="absolute bottom-2 right-3 flex items-center gap-1 px-2 py-1 rounded-full bg-emerald-500/90 hover:bg-emerald-500 text-zinc-950 text-[10px] font-semibold shadow-lg border-0"
                    title="Jump to latest answer"
                  >
                    <ArrowDown className="h-3 w-3" />
                    <span>New answer</span>
                  </button>
                )}
              </div>
            )}

            {activeTab === "response" && !clickThrough && displayContent && (
              <div className="flex items-center gap-1 px-3 pt-1.5 flex-wrap border-t border-border/40 flex-shrink-0 select-none">
                {QUICK_ACTIONS.map((action) => (
                  <button
                    key={action.label}
                    type="button"
                    disabled={isRequestPending}
                    onClick={() => sendFollowUpQuestion(action.prompt)}
                    className="px-2 py-0.5 rounded-full bg-muted/60 hover:bg-muted text-[10px] text-foreground/90 border border-border/40 disabled:opacity-40 transition-colors"
                    title={action.prompt}
                  >
                    {action.label}
                  </button>
                ))}
              </div>
            )}

            {activeTab === "response" && !clickThrough && (
              <form
                onSubmit={handleFollowUpSubmit}
                className="flex items-center gap-1.5 px-3 py-2 border-t border-border/50 flex-shrink-0"
              >
                <button
                  type="button"
                  onClick={toggleKeepPrevious}
                  className={`px-2 py-1.5 rounded text-[10px] font-medium border transition-colors flex-shrink-0 ${
                    keepPreviousOnFollowUp
                      ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/30"
                      : "bg-muted/40 text-muted-foreground border-border/40 hover:text-foreground"
                  }`}
                  title={
                    keepPreviousOnFollowUp
                      ? "Keep ON: new follow-up responses append below old ones (click to clear old instead)"
                      : "Clear ON: new follow-up responses replace old ones (click to keep old instead)"
                  }
                >
                  {keepPreviousOnFollowUp ? "Keep" : "Clear"}
                </button>
                <input
                  type="text"
                  value={followUpText}
                  onChange={(e) => setFollowUpText(e.target.value)}
                  onFocus={() => window.electronAPI.setInteractiveMouseEvents()}
                  placeholder="Ask a follow-up question..."
                  className="flex-1 min-w-0 bg-muted/50 text-foreground placeholder:text-muted-foreground/70 rounded px-2.5 py-1.5 text-xs border border-border/40 outline-none focus:border-primary/60 select-text"
                />
                <button
                  type="submit"
                  disabled={!followUpText.trim() || isRequestPending}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded text-xs font-medium bg-primary/80 hover:bg-primary text-primary-foreground disabled:opacity-40 border-0 flex-shrink-0"
                  title="Send follow-up question"
                >
                  <Send className="h-3 w-3" />
                  Send
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </>
  );
}
