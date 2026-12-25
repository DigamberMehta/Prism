import { useCallback, useEffect, useRef, useState } from "react";

import Initial from "@/components/Initial";
import Response from "@/components/Response";
import { memo } from "react";
import { useQueryClient } from "@tanstack/react-query";

const MemoizedInitial = memo(Initial);
const MemoizedResponse = memo(Response);

export default function Main() {
  const queryClient = useQueryClient();
  const [view, setView] = useState<"initial" | "response" | "followup">(
    "initial"
  );
  const [activeTab, setActiveTab] = useState<
    "response" | "notes" | "recent" | "logs"
  >("response");
  const [clickThrough, setClickThrough] = useState(false);
  const [unreadErrors, setUnreadErrors] = useState(0);
  const activeTabRef = useRef<"response" | "notes" | "recent" | "logs">(
    "response",
  );
  activeTabRef.current = activeTab;
  const containerRef = useRef<HTMLDivElement>(null);

  const clearUnreadErrors = useCallback(() => {
    setUnreadErrors(0);
  }, []);

  const handleToggleLogsTab = useCallback(() => {
    setView((currentView) => {
      if (currentView !== "response") {
        setActiveTab("logs");
        setUnreadErrors(0);
        return "response";
      }
      setActiveTab((prev) => {
        const next = prev === "logs" ? "response" : "logs";
        if (next === "logs") setUnreadErrors(0);
        return next;
      });
      return currentView;
    });
  }, []);

  const handleToggleNotesTab = useCallback(() => {
    setView((currentView) => {
      if (currentView !== "response") {
        setActiveTab("notes");
        return "response";
      }
      if (activeTabRef.current === "notes" || activeTabRef.current === "recent") {
        return "initial";
      }
      setActiveTab("notes");
      return currentView;
    });
  }, []);

  const handleToggleResponsePanel = useCallback(() => {
    setView((currentView) => {
      if (currentView !== "response") {
        setActiveTab("response");
        return "response";
      }
      if (activeTabRef.current !== "response") {
        setActiveTab("response");
        return "response";
      }
      return "initial";
    });
  }, []);

  const handleClosePanel = useCallback(() => {
    setView("initial");
  }, []);

  useEffect(() => {
    const cleanup = window.electronAPI.onResetView(() => {
      queryClient.invalidateQueries({
        queryKey: ["screenshots"],
      });
      queryClient.invalidateQueries({
        queryKey: ["response"],
      });
      queryClient.invalidateQueries({
        queryKey: ["new_response"],
      });
      setView("initial");
    });

    return () => {
      cleanup();
    };
  }, []);

  useEffect(() => {
    if (!containerRef.current) return;

    const updateDimensions = () => {
      if (!containerRef.current) return;
      const height = containerRef.current.scrollHeight;
      const width = containerRef.current.scrollWidth;
      window.electronAPI?.updateContentDimensions({ width, height });
    };

    const resizeObserver = new ResizeObserver(updateDimensions);
    resizeObserver.observe(containerRef.current);

    const mutationObserver = new MutationObserver(updateDimensions);
    mutationObserver.observe(containerRef.current, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });

    updateDimensions();

    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, [view]);

  useEffect(() => {
    const cleanupFunctions = [
      window.electronAPI.onResponseStart(() => {
        setActiveTab("response");
        setView("response");
      }),
      window.electronAPI.onResetView(() => {
        queryClient.removeQueries({
          queryKey: ["screenshots"],
        });
        queryClient.removeQueries({
          queryKey: ["response"],
        });
        setActiveTab("response");
        setView("initial");
      }),
      window.electronAPI.onLogToggle?.(() => {
        handleToggleLogsTab();
      }),
      (window.electronAPI as any).onAppLogEntry?.((entry: any) => {
        if (entry?.level === "error" && activeTabRef.current !== "logs") {
          setUnreadErrors((n) => n + 1);
        }
      }),
    ];
    return () => cleanupFunctions.forEach((fn) => fn?.());
  }, [view, queryClient, handleToggleLogsTab]);

  const handleToggleClickThrough = useCallback(() => {
    setClickThrough((prev) => {
      const next = !prev;
      if (next) {
        window.electronAPI.setIgnoreMouseEvents();
      }
      return next;
    });
  }, []);

  return (
    <div ref={containerRef}>
      {view === "initial" ? (
        <MemoizedInitial
          setView={setView}
          onToggleLogs={handleToggleLogsTab}
          onToggleNotes={handleToggleNotesTab}
          onToggleResponse={handleToggleResponsePanel}
          unreadErrors={unreadErrors}
          clickThrough={clickThrough}
          onToggleClickThrough={handleToggleClickThrough}
        />
      ) : view === "response" ? (
        <MemoizedResponse
          setView={setView}
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          onToggleLogs={handleToggleLogsTab}
          onToggleNotes={handleToggleNotesTab}
          onToggleResponse={handleToggleResponsePanel}
          onClosePanel={handleClosePanel}
          unreadErrors={unreadErrors}
          onClearUnreadErrors={clearUnreadErrors}
          clickThrough={clickThrough}
          onToggleClickThrough={handleToggleClickThrough}
        />
      ) : null}
    </div>
  );
}
