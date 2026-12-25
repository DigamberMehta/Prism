import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ClipboardPaste,
  Clock,
  Copy,
  Edit3,
  ExternalLink,
  Eye,
  File as FileIcon,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Paperclip,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { MarkdownSection } from "@/components/shared/MarkdownSection";

export interface NoteAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  storedPath: string;
  addedAt: number;
}

export interface NoteItem {
  id: string;
  title: string;
  description: string;
  pinned: boolean;
  attachments: NoteAttachment[];
  createdAt: number;
  updatedAt: number;
  lastViewedAt: number | null;
}

interface StagedFile {
  name: string;
  mimeType: string;
  size: number;
  sourcePath: string;
}

interface AttachmentPreview {
  attachmentId: string;
  kind: "text" | "image" | "unsupported";
  name: string;
  mimeType: string;
  content?: string;
  truncated?: boolean;
}

interface NotesPanelProps {
  section: "notes" | "recent";
  onSwitchSection: (section: "notes" | "recent") => void;
  fontSizePx: number;
}

type FilterMode = "all" | "pinned" | "files";
type PanelMode = "list" | "read" | "edit";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

function formatRelativeTime(ts: number | null): string {
  if (!ts) return "Never";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return "Yesterday";
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

function getFileIcon(mimeType: string, name: string) {
  const lower = (name || "").toLowerCase();
  if (mimeType.startsWith("image/")) {
    return <ImageIcon className="h-3.5 w-3.5 text-sky-300 flex-shrink-0" />;
  }
  if (
    mimeType.startsWith("text/") ||
    mimeType === "application/pdf" ||
    /\.(md|txt|json|csv|pdf|doc|docx|java|py|js|ts|tsx|sql|go|rs|cpp)$/.test(
      lower,
    )
  ) {
    return <FileText className="h-3.5 w-3.5 text-emerald-300 flex-shrink-0" />;
  }
  return <FileIcon className="h-3.5 w-3.5 text-muted-foreground flex-shrink-0" />;
}

function getSnippet(text: string): string {
  const compact = (text || "").replace(/\s+/g, " ").trim();
  if (!compact) return "No description";
  return compact.length > 140 ? `${compact.slice(0, 140)}…` : compact;
}

export default function NotesPanel({
  section,
  onSwitchSection,
  fontSizePx,
}: NotesPanelProps) {
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<PanelMode>("list");
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<FilterMode>("all");
  const [readFormat, setReadFormat] = useState<"formatted" | "raw">("formatted");
  const [notice, setNotice] = useState<{
    text: string;
    tone: "ok" | "error";
  } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [preview, setPreview] = useState<AttachmentPreview | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  // Draft editor state
  const [draftId, setDraftId] = useState<string | undefined>(undefined);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftDescription, setDraftDescription] = useState("");
  const [draftPinned, setDraftPinned] = useState(false);
  const [draftKeptAttachments, setDraftKeptAttachments] = useState<
    NoteAttachment[]
  >([]);
  const [draftNewFiles, setDraftNewFiles] = useState<StagedFile[]>([]);
  const [isSaving, setIsSaving] = useState(false);

  const titleInputRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const prevSectionRef = useRef<"notes" | "recent">(section);

  const showNotice = useCallback((text: string, tone: "ok" | "error" = "ok") => {
    setNotice({ text, tone });
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const loadNotes = useCallback(async () => {
    try {
      const api = window.electronAPI as any;
      const res = await api.listNotes?.();
      if (res?.success && Array.isArray(res.notes)) {
        setNotes(res.notes);
      }
    } catch (err) {
      console.error("Failed to load notes:", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadNotes();
  }, [loadNotes]);

  // When switching between top-level "Notes" and "Recent" tabs, return to the respective list.
  useEffect(() => {
    if (prevSectionRef.current !== section) {
      prevSectionRef.current = section;
      if (section === "recent") {
        setMode("list");
        setPreview(null);
        setConfirmDeleteId(null);
        loadNotes();
      } else if (mode === "list") {
        loadNotes();
      }
    }
  }, [section, mode, loadNotes]);

  const activeNote = useMemo(
    () => notes.find((n) => n.id === activeNoteId) || null,
    [notes, activeNoteId],
  );

  const isDirty = useMemo(() => {
    if (mode !== "edit") return false;
    if (!draftId) {
      return (
        draftTitle.trim().length > 0 ||
        draftDescription.length > 0 ||
        draftNewFiles.length > 0 ||
        draftPinned
      );
    }
    const orig = notes.find((n) => n.id === draftId);
    if (!orig) return true;
    return (
      draftTitle !== orig.title ||
      draftDescription !== orig.description ||
      draftPinned !== orig.pinned ||
      draftKeptAttachments.length !== orig.attachments.length ||
      draftNewFiles.length > 0
    );
  }, [
    mode,
    draftId,
    draftTitle,
    draftDescription,
    draftPinned,
    draftKeptAttachments.length,
    draftNewFiles.length,
    notes,
  ]);

  const startNewNote = useCallback(() => {
    setDraftId(undefined);
    setDraftTitle("");
    setDraftDescription("");
    setDraftPinned(false);
    setDraftKeptAttachments([]);
    setDraftNewFiles([]);
    setPreview(null);
    setConfirmDeleteId(null);
    setMode("edit");
    if (section !== "notes") onSwitchSection("notes");
    window.setTimeout(() => {
      window.electronAPI.setInteractiveMouseEvents();
      titleInputRef.current?.focus();
    }, 30);
  }, [section, onSwitchSection]);

  const startEditNote = useCallback((note: NoteItem) => {
    setDraftId(note.id);
    setDraftTitle(note.title);
    setDraftDescription(note.description);
    setDraftPinned(note.pinned);
    setDraftKeptAttachments(note.attachments);
    setDraftNewFiles([]);
    setPreview(null);
    setConfirmDeleteId(null);
    setMode("edit");
    window.setTimeout(() => {
      window.electronAPI.setInteractiveMouseEvents();
      titleInputRef.current?.focus();
    }, 30);
  }, []);

  const openNote = useCallback(
    async (note: NoteItem) => {
      setActiveNoteId(note.id);
      setPreview(null);
      setConfirmDeleteId(null);
      setMode("read");
      if (section !== "notes") onSwitchSection("notes");
      try {
        const res = await (window.electronAPI as any).markNoteViewed?.(note.id);
        if (res?.success && Array.isArray(res.notes)) {
          setNotes(res.notes);
        }
      } catch {
        // ignore
      }
    },
    [section, onSwitchSection],
  );

  const handleSave = useCallback(async () => {
    if (isSaving) return;
    if (
      !draftTitle.trim() &&
      !draftDescription.trim() &&
      draftKeptAttachments.length === 0 &&
      draftNewFiles.length === 0
    ) {
      showNotice("Add a title, description, or file first", "error");
      return;
    }
    setIsSaving(true);
    try {
      const api = window.electronAPI as any;
      const res = await api.saveNote({
        id: draftId,
        title: draftTitle,
        description: draftDescription,
        pinned: draftPinned,
        keepAttachmentIds: draftKeptAttachments.map((a) => a.id),
        newFilePaths: draftNewFiles.map((f) => f.sourcePath),
      });
      if (res?.success) {
        if (Array.isArray(res.notes)) setNotes(res.notes);
        if (res.note?.id) {
          setActiveNoteId(res.note.id);
          setMode("read");
        } else {
          setMode("list");
        }
        setDraftNewFiles([]);
        showNotice(draftId ? "Note updated" : "Note saved", "ok");
      } else {
        showNotice(res?.error || "Failed to save note", "error");
      }
    } catch (err) {
      showNotice(String(err), "error");
    } finally {
      setIsSaving(false);
    }
  }, [
    isSaving,
    draftId,
    draftTitle,
    draftDescription,
    draftPinned,
    draftKeptAttachments,
    draftNewFiles,
    showNotice,
  ]);

  const handleTogglePin = useCallback(
    async (note: NoteItem, e?: React.MouseEvent) => {
      e?.stopPropagation();
      try {
        const res = await (window.electronAPI as any).toggleNotePin?.({
          id: note.id,
        });
        if (res?.success && Array.isArray(res.notes)) {
          setNotes(res.notes);
          showNotice(!note.pinned ? "Pinned" : "Unpinned", "ok");
        }
      } catch {
        showNotice("Failed to update pin", "error");
      }
    },
    [showNotice],
  );

  const handleDeleteNote = useCallback(
    async (id: string) => {
      try {
        const res = await (window.electronAPI as any).deleteNote?.(id);
        if (res?.success && Array.isArray(res.notes)) {
          setNotes(res.notes);
          setConfirmDeleteId(null);
          if (activeNoteId === id) {
            setActiveNoteId(null);
            setMode("list");
            setPreview(null);
          }
          showNotice("Note deleted", "ok");
        }
      } catch {
        showNotice("Failed to delete note", "error");
      }
    },
    [activeNoteId, showNotice],
  );

  const handleClearRecent = useCallback(async () => {
    try {
      const res = await (window.electronAPI as any).clearRecentNotes?.();
      if (res?.success && Array.isArray(res.notes)) {
        setNotes(res.notes);
        showNotice("Recent history cleared", "ok");
      }
    } catch {
      showNotice("Failed to clear history", "error");
    }
  }, [showNotice]);

  const handlePickFiles = useCallback(async () => {
    try {
      const res = await (window.electronAPI as any).pickNoteFiles?.();
      if (res?.success && Array.isArray(res.files) && res.files.length > 0) {
        setDraftNewFiles((prev) => {
          const seen = new Set(prev.map((p) => p.sourcePath));
          const unique = res.files.filter(
            (f: StagedFile) => !seen.has(f.sourcePath),
          );
          return [...prev, ...unique];
        });
      } else if (res?.error) {
        showNotice(res.error, "error");
      }
    } catch (err) {
      showNotice(String(err), "error");
    }
  }, [showNotice]);

  const handleDropFiles = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingFiles(false);
    const fileList = Array.from(e.dataTransfer?.files || []);
    if (fileList.length === 0) return;
    const dropped: StagedFile[] = [];
    for (const file of fileList) {
      const filePath = (file as any).path;
      if (typeof filePath === "string" && filePath) {
        dropped.push({
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          size: file.size || 0,
          sourcePath: filePath,
        });
      }
    }
    if (dropped.length > 0) {
      setDraftNewFiles((prev) => {
        const seen = new Set(prev.map((p) => p.sourcePath));
        return [...prev, ...dropped.filter((f) => !seen.has(f.sourcePath))];
      });
    }
  }, []);

  const handlePasteClipboard = useCallback(async () => {
    let text = "";
    try {
      const res = await (window.electronAPI as any).readClipboardText?.();
      if (res?.success && typeof res.text === "string") {
        text = res.text;
      }
    } catch {
      // fall through
    }
    if (!text) {
      try {
        text = await navigator.clipboard.readText();
      } catch {
        // ignore
      }
    }
    if (!text) {
      showNotice("Clipboard is empty", "error");
      return;
    }
    const el = descriptionRef.current;
    if (el) {
      const start = el.selectionStart ?? draftDescription.length;
      const end = el.selectionEnd ?? draftDescription.length;
      const next =
        draftDescription.slice(0, start) + text + draftDescription.slice(end);
      setDraftDescription(next);
      window.setTimeout(() => {
        el.focus();
        const pos = start + text.length;
        el.setSelectionRange(pos, pos);
      }, 0);
    } else {
      setDraftDescription((prev) => (prev ? `${prev}\n${text}` : text));
    }
    showNotice("Pasted from clipboard", "ok");
  }, [draftDescription, showNotice]);

  const handleCopyNote = useCallback(
    async (note: NoteItem) => {
      const text = note.description || note.title;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopiedId(note.id);
      showNotice("Copied to clipboard", "ok");
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === note.id ? null : cur));
      }, 1500);
    },
    [showNotice],
  );

  const handleOpenAttachment = useCallback(
    async (noteId: string, attachmentId: string, reveal = false) => {
      try {
        const res = await (window.electronAPI as any).openNoteAttachment?.({
          noteId,
          attachmentId,
          reveal,
        });
        if (!res?.success && res?.error) {
          showNotice(res.error, "error");
        }
      } catch (err) {
        showNotice(String(err), "error");
      }
    },
    [showNotice],
  );

  const handlePreviewAttachment = useCallback(
    async (noteId: string, att: NoteAttachment) => {
      if (preview?.attachmentId === att.id) {
        setPreview(null);
        return;
      }
      setPreviewLoadingId(att.id);
      try {
        const res = await (window.electronAPI as any).previewNoteAttachment?.({
          noteId,
          attachmentId: att.id,
        });
        if (res?.success) {
          if (res.kind === "unsupported") {
            await handleOpenAttachment(noteId, att.id, false);
            setPreview(null);
          } else {
            setPreview({
              attachmentId: att.id,
              kind: res.kind,
              name: res.name || att.name,
              mimeType: res.mimeType || att.mimeType,
              content: res.content,
              truncated: res.truncated,
            });
          }
        } else {
          showNotice(res?.error || "Could not preview file", "error");
        }
      } catch (err) {
        showNotice(String(err), "error");
      } finally {
        setPreviewLoadingId(null);
      }
    },
    [preview, handleOpenAttachment, showNotice],
  );

  // Cmd/Ctrl+S to save while editing
  useEffect(() => {
    if (mode !== "edit") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        handleSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, handleSave]);

  const filteredNotes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return notes.filter((n) => {
      if (filter === "pinned" && !n.pinned) return false;
      if (filter === "files" && n.attachments.length === 0) return false;
      if (!q) return true;
      return (
        n.title.toLowerCase().includes(q) ||
        n.description.toLowerCase().includes(q) ||
        n.attachments.some((a) => a.name.toLowerCase().includes(q))
      );
    });
  }, [notes, search, filter]);

  const pinnedNotes = useMemo(
    () => filteredNotes.filter((n) => n.pinned),
    [filteredNotes],
  );
  const otherNotes = useMemo(
    () => filteredNotes.filter((n) => !n.pinned),
    [filteredNotes],
  );

  const recentNotes = useMemo(() => {
    return notes
      .filter((n) => typeof n.lastViewedAt === "number" && n.lastViewedAt > 0)
      .sort((a, b) => (b.lastViewedAt || 0) - (a.lastViewedAt || 0));
  }, [notes]);

  const renderNoteCard = (
    note: NoteItem,
    opts?: { showViewedTime?: boolean },
  ) => {
    const isConfirming = confirmDeleteId === note.id;
    return (
      <div
        key={note.id}
        onClick={() => {
          if (!isConfirming) openNote(note);
        }}
        className={`group rounded-md px-2.5 py-2 border transition-colors ${
          note.pinned
            ? "bg-amber-500/[0.06] border-amber-400/25 hover:bg-amber-500/[0.11] hover:border-amber-400/40"
            : "bg-muted/25 border-border/40 hover:bg-muted/45 hover:border-border/70"
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              {note.pinned && (
                <Pin className="h-3 w-3 text-amber-300 flex-shrink-0" />
              )}
              <span className="text-[12px] font-semibold text-foreground truncate">
                {note.title || "Untitled Note"}
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground/90 mt-0.5 line-clamp-2 leading-snug break-words">
              {getSnippet(note.description)}
            </p>
          </div>

          <div
            className="flex items-center gap-0.5 flex-shrink-0"
            onClick={(e) => e.stopPropagation()}
          >
            {isConfirming ? (
              <>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(null)}
                  className="px-1.5 py-0.5 rounded text-[9.5px] bg-muted/70 hover:bg-muted text-foreground border-0"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => handleDeleteNote(note.id)}
                  className="px-1.5 py-0.5 rounded text-[9.5px] bg-red-500/80 hover:bg-red-500 text-white border-0"
                >
                  Delete
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={(e) => handleTogglePin(note, e)}
                  className={`p-1 rounded border-0 transition-colors ${
                    note.pinned
                      ? "text-amber-300 bg-amber-500/15 hover:bg-amber-500/25"
                      : "text-muted-foreground/70 bg-transparent hover:bg-muted/70 hover:text-foreground opacity-70 group-hover:opacity-100"
                  }`}
                  title={note.pinned ? "Unpin note" : "Pin note to top"}
                >
                  {note.pinned ? (
                    <PinOff className="h-3 w-3" />
                  ) : (
                    <Pin className="h-3 w-3" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => startEditNote(note)}
                  className="p-1 rounded border-0 bg-transparent hover:bg-muted/70 text-muted-foreground/70 hover:text-foreground opacity-70 group-hover:opacity-100"
                  title="Edit note"
                >
                  <Edit3 className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(note.id)}
                  className="p-1 rounded border-0 bg-transparent hover:bg-red-500/20 text-muted-foreground/70 hover:text-red-300 opacity-70 group-hover:opacity-100"
                  title="Delete note"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 mt-1.5 text-[9.5px] text-muted-foreground/80">
          {opts?.showViewedTime ? (
            <span className="flex items-center gap-1 text-sky-300/90 tabular-nums">
              <Clock className="h-2.5 w-2.5" />
              Viewed {formatRelativeTime(note.lastViewedAt)}
            </span>
          ) : (
            <span className="tabular-nums">
              Updated {formatRelativeTime(note.updatedAt)}
            </span>
          )}
          {note.attachments.length > 0 && (
            <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-muted/60 text-foreground/80">
              <Paperclip className="h-2.5 w-2.5" />
              {note.attachments.length}
            </span>
          )}
        </div>
      </div>
    );
  };

  // --- RECENTLY VIEWED LIST ---
  if (section === "recent") {
    return (
      <div className="flex flex-col flex-1 min-h-[240px] max-h-[450px] overflow-hidden px-3 py-2.5 gap-2">
        <div className="flex items-center justify-between gap-2 flex-shrink-0">
          <div className="flex items-center gap-1.5">
            <Clock className="h-3.5 w-3.5 text-sky-300" />
            <span className="text-[11px] font-semibold text-foreground">
              Recently Viewed
            </span>
            <span className="text-[9.5px] px-1.5 py-0.5 rounded-full bg-muted/70 text-muted-foreground tabular-nums">
              {recentNotes.length}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {notice && (
              <span
                className={`text-[10px] ${
                  notice.tone === "ok" ? "text-emerald-300" : "text-red-300"
                }`}
              >
                {notice.text}
              </span>
            )}
            {recentNotes.length > 0 && (
              <button
                type="button"
                onClick={handleClearRecent}
                className="px-2 py-1 rounded text-[10px] bg-muted/50 hover:bg-muted text-muted-foreground hover:text-foreground border-0"
                title="Clear recently viewed history (keeps all notes saved)"
              >
                Clear history
              </button>
            )}
            <button
              type="button"
              onClick={startNewNote}
              className="flex items-center gap-1 px-2 py-1 rounded text-[10px] font-medium bg-primary/85 hover:bg-primary text-primary-foreground border-0"
            >
              <Plus className="h-3 w-3" />
              New
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto space-y-1.5 pr-0.5">
          {loading ? (
            <div className="text-[11px] text-muted-foreground py-8 text-center">
              Loading recent notes…
            </div>
          ) : recentNotes.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-10 px-4 text-center rounded-md border border-dashed border-border/50 bg-muted/15">
              <Clock className="h-6 w-6 text-muted-foreground/50 mb-2" />
              <div className="text-[11.5px] font-medium text-foreground/85">
                No recently viewed notes yet
              </div>
              <p className="text-[10.5px] text-muted-foreground mt-1 max-w-[260px]">
                Open any saved note from the Notes tab to read it and it will appear here automatically.
              </p>
              <button
                type="button"
                onClick={() => onSwitchSection("notes")}
                className="mt-3 px-2.5 py-1 rounded text-[10.5px] bg-muted/70 hover:bg-muted text-foreground border-0"
              >
                Go to Notes
              </button>
            </div>
          ) : (
            recentNotes.map((note) =>
              renderNoteCard(note, { showViewedTime: true }),
            )
          )}
        </div>
      </div>
    );
  }

  // --- NOTE EDITOR ---
  if (mode === "edit") {
    const wordCount = draftDescription.trim()
      ? draftDescription.trim().split(/\s+/).length
      : 0;

    return (
      <div
        className={`flex flex-col flex-1 min-h-[260px] max-h-[450px] overflow-hidden px-3 py-2.5 gap-2 ${
          isDraggingFiles ? "ring-1 ring-inset ring-sky-400/60 bg-sky-500/5" : ""
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          setIsDraggingFiles(true);
        }}
        onDragLeave={() => setIsDraggingFiles(false)}
        onDrop={handleDropFiles}
      >
        {/* Editor top bar */}
        <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-border/50 flex-shrink-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <button
              type="button"
              onClick={() => {
                if (draftId && activeNoteId === draftId) {
                  setMode("read");
                } else {
                  setMode("list");
                }
                setDraftNewFiles([]);
              }}
              className="flex items-center gap-1 px-1.5 py-1 rounded text-[10.5px] bg-transparent hover:bg-muted/60 text-muted-foreground hover:text-foreground border-0"
            >
              <ArrowLeft className="h-3 w-3" />
              Back
            </button>
            <span className="text-[11px] font-semibold text-foreground/90 truncate">
              {draftId ? "Edit Note" : "New Note"}
            </span>
          </div>

          <div className="flex items-center gap-1 flex-shrink-0">
            <button
              type="button"
              onClick={() => setDraftPinned((p) => !p)}
              className={`flex items-center gap-1 px-2 py-1 rounded text-[10px] font-medium border transition-colors ${
                draftPinned
                  ? "bg-amber-500/20 text-amber-200 border-amber-400/40"
                  : "bg-muted/40 hover:bg-muted text-muted-foreground hover:text-foreground border-border/40"
              }`}
              title={draftPinned ? "Unpin note" : "Pin note to top"}
            >
              <Pin className="h-3 w-3" />
              {draftPinned ? "Pinned" : "Pin"}
            </button>
            <button
              type="button"
              disabled={isSaving}
              onClick={handleSave}
              className="flex items-center gap-1 px-2.5 py-1 rounded text-[10.5px] font-semibold bg-emerald-500/85 hover:bg-emerald-500 text-zinc-950 disabled:opacity-40 border-0"
              title="Save note (⌘S)"
            >
              <Check className="h-3 w-3" />
              {isSaving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>

        {/* Title input */}
        <input
          ref={titleInputRef}
          type="text"
          value={draftTitle}
          onChange={(e) => setDraftTitle(e.target.value)}
          onFocus={() => window.electronAPI.setInteractiveMouseEvents()}
          placeholder="Note title…"
          className="w-full bg-muted/35 text-foreground placeholder:text-muted-foreground/60 rounded-md px-2.5 py-1.5 text-[12.5px] font-semibold border border-border/50 outline-none focus:border-primary/60 select-text flex-shrink-0"
        />

        {/* Description toolbar */}
        <div className="flex items-center justify-between gap-2 flex-shrink-0">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handlePasteClipboard}
              className="flex items-center gap-1 px-2 py-0.5 rounded text-[10px] bg-sky-500/15 hover:bg-sky-500/25 text-sky-200 border border-sky-400/30"
              title="Paste text from clipboard into description"
            >
              <ClipboardPaste className="h-3 w-3" />
              Paste
            </button>
            <button
              type="button"
              onClick={handlePickFiles}
              className="flex items-center gap-1 px-2 py-0.5 rounded text-[10px] bg-muted/55 hover:bg-muted text-foreground/90 border border-border/40"
              title="Attach files (PDF, images, docs, code, text)"
            >
              <Paperclip className="h-3 w-3" />
              Add File
            </button>
          </div>
          <span className="text-[9.5px] text-muted-foreground tabular-nums">
            {wordCount} {wordCount === 1 ? "word" : "words"} ·{" "}
            {draftDescription.length} chars
          </span>
        </div>

        {/* Description textarea */}
        <textarea
          ref={descriptionRef}
          value={draftDescription}
          onChange={(e) => setDraftDescription(e.target.value)}
          onFocus={() => window.electronAPI.setInteractiveMouseEvents()}
          placeholder="Paste notes, snippets, answers, links, or drop files here…"
          style={{ fontSize: `${fontSizePx}px` }}
          className="flex-1 min-h-[120px] w-full resize-none bg-muted/30 text-foreground placeholder:text-muted-foreground/55 rounded-md px-2.5 py-2 leading-relaxed border border-border/50 outline-none focus:border-primary/60 select-text font-sans"
        />

        {/* Attachments strip */}
        {(draftKeptAttachments.length > 0 || draftNewFiles.length > 0) && (
          <div className="flex flex-wrap gap-1.5 max-h-[72px] overflow-y-auto flex-shrink-0">
            {draftKeptAttachments.map((att) => (
              <div
                key={att.id}
                className="flex items-center gap-1.5 px-2 py-1 rounded bg-muted/50 border border-border/45 text-[10px] max-w-full"
              >
                {getFileIcon(att.mimeType, att.name)}
                <span className="truncate max-w-[160px] text-foreground/90">
                  {att.name}
                </span>
                <span className="text-muted-foreground text-[9px] tabular-nums">
                  {formatBytes(att.size)}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setDraftKeptAttachments((prev) =>
                      prev.filter((a) => a.id !== att.id),
                    )
                  }
                  className="p-0.5 rounded bg-transparent hover:bg-red-500/20 text-muted-foreground hover:text-red-300 border-0"
                  title="Remove attachment"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            ))}
            {draftNewFiles.map((f) => (
              <div
                key={f.sourcePath}
                className="flex items-center gap-1.5 px-2 py-1 rounded bg-emerald-500/10 border border-emerald-400/35 text-[10px] max-w-full"
              >
                {getFileIcon(f.mimeType, f.name)}
                <span className="truncate max-w-[150px] text-emerald-100">
                  {f.name}
                </span>
                <span className="text-emerald-300/80 text-[9px] tabular-nums">
                  {formatBytes(f.size)} · new
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setDraftNewFiles((prev) =>
                      prev.filter((item) => item.sourcePath !== f.sourcePath),
                    )
                  }
                  className="p-0.5 rounded bg-transparent hover:bg-red-500/20 text-muted-foreground hover:text-red-300 border-0"
                  title="Remove staged file"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center justify-between text-[9.5px] text-muted-foreground pt-0.5 flex-shrink-0">
          <span>
            {notice ? (
              <span
                className={
                  notice.tone === "ok" ? "text-emerald-300" : "text-red-300"
                }
              >
                {notice.text}
              </span>
            ) : isDraggingFiles ? (
              <span className="text-sky-300 font-medium">
                Drop files to attach…
              </span>
            ) : isDirty ? (
              <span className="text-amber-300/90">Unsaved changes</span>
            ) : (
              "Supports Markdown, code & drag-and-drop files"
            )}
          </span>
          <span className="text-muted-foreground/70">⌘S to save</span>
        </div>
      </div>
    );
  }

  // --- NOTE READER ---
  if (mode === "read" && activeNote) {
    const isConfirming = confirmDeleteId === activeNote.id;

    return (
      <div className="flex flex-col flex-1 min-h-[260px] max-h-[450px] overflow-hidden px-3 py-2.5 gap-2">
        {/* Reader action bar */}
        <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-border/50 flex-shrink-0">
          <button
            type="button"
            onClick={() => {
              setMode("list");
              setPreview(null);
              setConfirmDeleteId(null);
            }}
            className="flex items-center gap-1 px-1.5 py-1 rounded text-[10.5px] bg-transparent hover:bg-muted/60 text-muted-foreground hover:text-foreground border-0"
          >
            <ArrowLeft className="h-3 w-3" />
            All Notes
          </button>

          <div className="flex items-center gap-1 flex-shrink-0">
            {notice && (
              <span
                className={`text-[10px] mr-1 ${
                  notice.tone === "ok" ? "text-emerald-300" : "text-red-300"
                }`}
              >
                {notice.text}
              </span>
            )}
            {isConfirming ? (
              <>
                <span className="text-[10px] text-red-300 mr-0.5">Delete?</span>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(null)}
                  className="px-2 py-0.5 rounded text-[10px] bg-muted/70 hover:bg-muted text-foreground border-0"
                >
                  No
                </button>
                <button
                  type="button"
                  onClick={() => handleDeleteNote(activeNote.id)}
                  className="px-2 py-0.5 rounded text-[10px] bg-red-500/85 hover:bg-red-500 text-white border-0"
                >
                  Yes
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => handleTogglePin(activeNote)}
                  className={`flex items-center gap-1 px-1.5 py-1 rounded text-[10px] border transition-colors ${
                    activeNote.pinned
                      ? "bg-amber-500/20 text-amber-200 border-amber-400/40"
                      : "bg-muted/40 hover:bg-muted text-muted-foreground hover:text-foreground border-transparent"
                  }`}
                  title={activeNote.pinned ? "Unpin note" : "Pin note"}
                >
                  <Pin className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => handleCopyNote(activeNote)}
                  className="flex items-center gap-1 px-1.5 py-1 rounded text-[10px] bg-muted/40 hover:bg-muted text-foreground/85 border-0"
                  title="Copy description"
                >
                  {copiedId === activeNote.id ? (
                    <Check className="h-3 w-3 text-emerald-300" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => startEditNote(activeNote)}
                  className="flex items-center gap-1 px-2 py-1 rounded text-[10px] font-medium bg-muted/55 hover:bg-muted text-foreground border-0"
                  title="Edit note"
                >
                  <Edit3 className="h-3 w-3" />
                  Edit
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(activeNote.id)}
                  className="p-1 rounded bg-transparent hover:bg-red-500/20 text-muted-foreground hover:text-red-300 border-0"
                  title="Delete note"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </>
            )}
          </div>
        </div>

        {/* Scrollable reader body */}
        <div className="flex-1 min-h-0 overflow-y-auto pr-1 space-y-3 select-text">
          <div>
            <div className="flex items-center gap-1.5">
              {activeNote.pinned && (
                <Pin className="h-3.5 w-3.5 text-amber-300 flex-shrink-0" />
              )}
              <h2 className="text-[14px] font-semibold text-foreground leading-snug break-words">
                {activeNote.title || "Untitled Note"}
              </h2>
            </div>
            <div className="flex items-center justify-between gap-2 mt-1">
              <div className="flex items-center gap-2 text-[9.5px] text-muted-foreground tabular-nums">
                <span>Updated {formatRelativeTime(activeNote.updatedAt)}</span>
                {activeNote.lastViewedAt && (
                  <span>· Viewed {formatRelativeTime(activeNote.lastViewedAt)}</span>
                )}
              </div>
              {activeNote.description.trim() && (
                <div className="flex items-center gap-0.5 rounded bg-muted/50 p-0.5 select-none">
                  <button
                    type="button"
                    onClick={() => setReadFormat("formatted")}
                    className={`px-1.5 py-0.5 rounded text-[9px] font-medium border-0 ${
                      readFormat === "formatted"
                        ? "bg-background/90 text-foreground"
                        : "bg-transparent text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Formatted
                  </button>
                  <button
                    type="button"
                    onClick={() => setReadFormat("raw")}
                    className={`px-1.5 py-0.5 rounded text-[9px] font-medium border-0 ${
                      readFormat === "raw"
                        ? "bg-background/90 text-foreground"
                        : "bg-transparent text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Raw
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Description reader */}
          <div className="rounded-md bg-muted/20 border border-border/35 px-3 py-2.5">
            {activeNote.description.trim() ? (
              readFormat === "formatted" ? (
                <MarkdownSection
                  content={activeNote.description}
                  isLoading={false}
                  fontSizePx={fontSizePx}
                  miniMode={false}
                />
              ) : (
                <pre
                  style={{ fontSize: `${fontSizePx}px` }}
                  className="whitespace-pre-wrap break-words font-mono text-foreground/95 leading-relaxed m-0 select-text"
                >
                  {activeNote.description}
                </pre>
              )
            ) : (
              <span className="text-[11px] text-muted-foreground italic">
                No description yet. Click Edit to paste text or notes.
              </span>
            )}
          </div>

          {/* Attached files */}
          {activeNote.attachments.length > 0 && (
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground select-none">
                <Paperclip className="h-3 w-3" />
                <span>Attachments ({activeNote.attachments.length})</span>
              </div>
              <div className="space-y-1">
                {activeNote.attachments.map((att) => {
                  const isPreviewOpen = preview?.attachmentId === att.id;
                  return (
                    <div
                      key={att.id}
                      className={`rounded-md border px-2.5 py-1.5 flex items-center gap-2 transition-colors ${
                        isPreviewOpen
                          ? "bg-sky-500/10 border-sky-400/35"
                          : "bg-muted/30 border-border/40 hover:bg-muted/45"
                      }`}
                    >
                      {getFileIcon(att.mimeType, att.name)}
                      <div className="min-w-0 flex-1">
                        <div className="text-[11px] text-foreground truncate">
                          {att.name}
                        </div>
                        <div className="text-[9px] text-muted-foreground tabular-nums">
                          {formatBytes(att.size)}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 flex-shrink-0 select-none">
                        <button
                          type="button"
                          onClick={() =>
                            handlePreviewAttachment(activeNote.id, att)
                          }
                          disabled={previewLoadingId === att.id}
                          className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9.5px] bg-muted/60 hover:bg-muted text-foreground/90 border-0"
                          title="Preview file inline (or open externally)"
                        >
                          <Eye className="h-2.5 w-2.5" />
                          {previewLoadingId === att.id
                            ? "…"
                            : isPreviewOpen
                              ? "Hide"
                              : "View"}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleOpenAttachment(activeNote.id, att.id, false)
                          }
                          className="p-1 rounded bg-transparent hover:bg-muted/70 text-muted-foreground hover:text-foreground border-0"
                          title="Open with default app"
                        >
                          <ExternalLink className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleOpenAttachment(activeNote.id, att.id, true)
                          }
                          className="p-1 rounded bg-transparent hover:bg-muted/70 text-muted-foreground hover:text-foreground border-0"
                          title="Reveal in folder"
                        >
                          <FolderOpen className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {preview && (
                <div className="rounded-md border border-sky-400/30 bg-zinc-950/80 overflow-hidden mt-1.5">
                  <div className="flex items-center justify-between px-2.5 py-1 border-b border-border/40 bg-muted/30 select-none">
                    <span className="text-[10px] font-medium text-sky-200 truncate">
                      {preview.name}
                      {preview.truncated ? " (first 120 KB)" : ""}
                    </span>
                    <button
                      type="button"
                      onClick={() => setPreview(null)}
                      className="p-0.5 rounded bg-transparent hover:bg-muted text-muted-foreground hover:text-foreground border-0"
                      title="Close preview"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                  {preview.kind === "image" && preview.content ? (
                    <div className="p-2 flex justify-center bg-black/30">
                      <img
                        src={preview.content}
                        alt={preview.name}
                        className="max-h-[240px] max-w-full rounded object-contain"
                      />
                    </div>
                  ) : (
                    <pre className="p-2.5 max-h-[200px] overflow-auto text-[10.5px] leading-relaxed font-mono text-foreground/90 whitespace-pre-wrap break-words m-0 select-text">
                      {preview.content || "(empty file)"}
                    </pre>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  // --- NOTES LIST ---
  const pinnedTotal = notes.filter((n) => n.pinned).length;
  const withFilesTotal = notes.filter((n) => n.attachments.length > 0).length;

  return (
    <div className="flex flex-col flex-1 min-h-[240px] max-h-[450px] overflow-hidden px-3 py-2.5 gap-2">
      {/* Search & New button */}
      <div className="flex items-center gap-1.5 flex-shrink-0">
        <div className="relative flex-1 min-w-0">
          <Search className="h-3 w-3 text-muted-foreground/70 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onFocus={() => window.electronAPI.setInteractiveMouseEvents()}
            placeholder="Search notes or files…"
            className="w-full bg-muted/40 text-foreground placeholder:text-muted-foreground/65 rounded-md pl-7 pr-6 py-1 text-[11px] border border-border/45 outline-none focus:border-primary/60 select-text"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded bg-transparent hover:bg-muted text-muted-foreground border-0"
              title="Clear search"
            >
              <X className="h-2.5 w-2.5" />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={startNewNote}
          className="flex items-center gap-1 px-2.5 py-1 rounded-md text-[10.5px] font-semibold bg-primary/90 hover:bg-primary text-primary-foreground border-0 flex-shrink-0"
          title="Create a new note"
        >
          <Plus className="h-3 w-3" />
          New Note
        </button>
      </div>

      {/* Filter pills + status notice */}
      <div className="flex items-center justify-between gap-2 flex-shrink-0 select-none">
        <div className="flex items-center gap-1">
          {(
            [
              { id: "all", label: `All (${notes.length})` },
              { id: "pinned", label: `Pinned (${pinnedTotal})` },
              { id: "files", label: `Files (${withFilesTotal})` },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setFilter(item.id)}
              className={`px-2 py-0.5 rounded-full text-[9.5px] font-medium border transition-colors ${
                filter === item.id
                  ? "bg-foreground/15 text-foreground border-border/80"
                  : "bg-transparent text-muted-foreground hover:text-foreground border-transparent hover:bg-muted/40"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
        {notice && (
          <span
            className={`text-[10px] ${
              notice.tone === "ok" ? "text-emerald-300" : "text-red-300"
            }`}
          >
            {notice.text}
          </span>
        )}
      </div>

      {/* Scrollable notes list */}
      <div className="flex-1 min-h-0 overflow-y-auto space-y-2.5 pr-0.5">
        {loading ? (
          <div className="text-[11px] text-muted-foreground py-8 text-center">
            Loading notes…
          </div>
        ) : filteredNotes.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-9 px-4 text-center rounded-md border border-dashed border-border/50 bg-muted/15">
            <FileText className="h-6 w-6 text-muted-foreground/50 mb-2" />
            <div className="text-[11.5px] font-medium text-foreground/85">
              {notes.length === 0
                ? "No saved notes yet"
                : "No notes match your filter"}
            </div>
            <p className="text-[10.5px] text-muted-foreground mt-1 max-w-[260px]">
              {notes.length === 0
                ? "Save pasted text, references, code snippets, and attached files to read anytime."
                : "Try clearing your search or switching back to All."}
            </p>
            {notes.length === 0 ? (
              <button
                type="button"
                onClick={startNewNote}
                className="mt-3 flex items-center gap-1 px-2.5 py-1 rounded text-[10.5px] font-medium bg-primary/85 hover:bg-primary text-primary-foreground border-0"
              >
                <Plus className="h-3 w-3" />
                Create your first note
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setSearch("");
                  setFilter("all");
                }}
                className="mt-3 px-2.5 py-1 rounded text-[10.5px] bg-muted/70 hover:bg-muted text-foreground border-0"
              >
                Reset filters
              </button>
            )}
          </div>
        ) : (
          <>
            {pinnedNotes.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1 text-[9.5px] font-semibold uppercase tracking-wider text-amber-300/90 px-0.5 select-none">
                  <Pin className="h-2.5 w-2.5" />
                  <span>Pinned</span>
                </div>
                <div className="space-y-1.5">
                  {pinnedNotes.map((note) => renderNoteCard(note))}
                </div>
              </div>
            )}

            {otherNotes.length > 0 && (
              <div className="space-y-1.5">
                {pinnedNotes.length > 0 && (
                  <div className="text-[9.5px] font-semibold uppercase tracking-wider text-muted-foreground/80 px-0.5 select-none">
                    All Notes
                  </div>
                )}
                <div className="space-y-1.5">
                  {otherNotes.map((note) => renderNoteCard(note))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
