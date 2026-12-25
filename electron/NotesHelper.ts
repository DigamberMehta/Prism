import { app, dialog, shell } from "electron";
import fs from "node:fs";
import path from "node:path";
import { v4 as uuidv4 } from "uuid";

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

export interface PickedNoteFile {
  name: string;
  mimeType: string;
  size: number;
  sourcePath: string;
}

export interface SaveNotePayload {
  id?: string;
  title: string;
  description: string;
  pinned?: boolean;
  keepAttachmentIds?: string[];
  newFilePaths?: string[];
}

const MIME_MAP: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".log": "text/plain",
  ".java": "text/plain",
  ".py": "text/plain",
  ".js": "text/plain",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".jsx": "text/plain",
  ".sql": "text/plain",
  ".cpp": "text/plain",
  ".c": "text/plain",
  ".h": "text/plain",
  ".go": "text/plain",
  ".rs": "text/plain",
  ".xml": "text/plain",
  ".yaml": "text/plain",
  ".yml": "text/plain",
  ".html": "text/plain",
  ".css": "text/plain",
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx":
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".zip": "application/zip",
};

const TEXT_PREVIEW_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".csv",
  ".json",
  ".log",
  ".java",
  ".py",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".sql",
  ".cpp",
  ".c",
  ".h",
  ".go",
  ".rs",
  ".xml",
  ".yaml",
  ".yml",
  ".html",
  ".css",
]);

const IMAGE_PREVIEW_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const MAX_TEXT_PREVIEW_BYTES = 120 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 5 * 1024 * 1024;

function sanitizeFileName(name: string): string {
  return path.basename(name).replace(/[^\w.\- ()+]/g, "_") || "attachment";
}

export class NotesHelper {
  private notes: NoteItem[] = [];
  private storePath: string;
  private filesDir: string;
  private log?: (msg: string, level?: "info" | "warn" | "error" | "api") => void;

  constructor(
    log?: (msg: string, level?: "info" | "warn" | "error" | "api") => void,
  ) {
    this.log = log;
    this.storePath = path.join(app.getPath("userData"), "notes.json");
    this.filesDir = path.join(app.getPath("userData"), "note-files");
    fs.mkdirSync(this.filesDir, { recursive: true });
    this.load();
  }

  private writeLog(
    msg: string,
    level: "info" | "warn" | "error" | "api" = "info",
  ): void {
    if (this.log) this.log(`[Notes] ${msg}`, level);
    else console.log(`[Notes] ${msg}`);
  }

  private detectMimeType(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    return MIME_MAP[ext] || "application/octet-stream";
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.storePath)) {
        this.notes = [];
        return;
      }
      const raw = fs.readFileSync(this.storePath, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.notes = parsed
          .filter((n) => n && typeof n.id === "string")
          .map((n) => ({
            id: n.id,
            title: typeof n.title === "string" ? n.title : "Untitled",
            description: typeof n.description === "string" ? n.description : "",
            pinned: Boolean(n.pinned),
            attachments: Array.isArray(n.attachments)
              ? n.attachments.filter(
                  (a: NoteAttachment) =>
                    a && typeof a.id === "string" && typeof a.storedPath === "string",
                )
              : [],
            createdAt: typeof n.createdAt === "number" ? n.createdAt : Date.now(),
            updatedAt: typeof n.updatedAt === "number" ? n.updatedAt : Date.now(),
            lastViewedAt:
              typeof n.lastViewedAt === "number" ? n.lastViewedAt : null,
          }));
      }
    } catch (err) {
      console.error("Failed to load notes.json:", err);
      this.notes = [];
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      const tmpPath = `${this.storePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.notes, null, 2), "utf-8");
      fs.renameSync(tmpPath, this.storePath);
    } catch (err) {
      console.error("Failed to save notes.json:", err);
    }
  }

  private sortNotes(list: NoteItem[]): NoteItem[] {
    return [...list].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }

  public listNotes(): NoteItem[] {
    return this.sortNotes(this.notes).map((n) => ({
      ...n,
      attachments: n.attachments.map((a) => ({ ...a })),
    }));
  }

  public async pickFiles(): Promise<{
    success: boolean;
    files: PickedNoteFile[];
    error?: string;
  }> {
    try {
      const result = await dialog.showOpenDialog({
        title: "Attach Files to Note",
        properties: ["openFile", "multiSelections"],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { success: true, files: [] };
      }
      const files: PickedNoteFile[] = [];
      for (const sourcePath of result.filePaths) {
        try {
          const stat = await fs.promises.stat(sourcePath);
          if (!stat.isFile()) continue;
          files.push({
            name: path.basename(sourcePath),
            mimeType: this.detectMimeType(sourcePath),
            size: stat.size,
            sourcePath,
          });
        } catch (err) {
          this.writeLog(
            `Skipped unreadable file "${path.basename(sourcePath)}": ${String(err)}`,
            "warn",
          );
        }
      }
      return { success: true, files };
    } catch (err) {
      return { success: false, files: [], error: String(err) };
    }
  }

  private copyAttachmentIntoNote(
    noteId: string,
    sourcePath: string,
  ): NoteAttachment | null {
    try {
      if (!fs.existsSync(sourcePath)) return null;
      const stat = fs.statSync(sourcePath);
      if (!stat.isFile()) return null;

      const noteDir = path.join(this.filesDir, noteId);
      fs.mkdirSync(noteDir, { recursive: true });

      const attId = uuidv4();
      const origName = path.basename(sourcePath);
      const safeName = sanitizeFileName(origName);
      const storedPath = path.join(noteDir, `${attId}-${safeName}`);
      fs.copyFileSync(sourcePath, storedPath);

      return {
        id: attId,
        name: origName,
        mimeType: this.detectMimeType(sourcePath),
        size: stat.size,
        storedPath,
        addedAt: Date.now(),
      };
    } catch (err) {
      this.writeLog(`Failed copying attachment: ${String(err)}`, "error");
      return null;
    }
  }

  public saveNote(payload: SaveNotePayload): {
    success: boolean;
    note?: NoteItem;
    notes: NoteItem[];
    error?: string;
  } {
    try {
      const now = Date.now();
      const cleanTitle = (payload.title || "").trim() || "Untitled Note";
      const description = typeof payload.description === "string" ? payload.description : "";

      if (payload.id) {
        const existing = this.notes.find((n) => n.id === payload.id);
        if (!existing) {
          return {
            success: false,
            notes: this.listNotes(),
            error: "Note not found",
          };
        }

        const keepSet = payload.keepAttachmentIds
          ? new Set(payload.keepAttachmentIds)
          : new Set(existing.attachments.map((a) => a.id));

        const kept: NoteAttachment[] = [];
        for (const att of existing.attachments) {
          if (keepSet.has(att.id)) {
            kept.push(att);
          } else {
            this.removeFileQuietly(att.storedPath);
          }
        }

        if (Array.isArray(payload.newFilePaths)) {
          for (const sourcePath of payload.newFilePaths) {
            const added = this.copyAttachmentIntoNote(existing.id, sourcePath);
            if (added) kept.push(added);
          }
        }

        existing.title = cleanTitle;
        existing.description = description;
        if (typeof payload.pinned === "boolean") {
          existing.pinned = payload.pinned;
        }
        existing.attachments = kept;
        existing.updatedAt = now;
        this.save();
        this.writeLog(`Updated note "${existing.title}"`, "info");
        return {
          success: true,
          note: { ...existing, attachments: existing.attachments.map((a) => ({ ...a })) },
          notes: this.listNotes(),
        };
      }

      const id = uuidv4();
      const attachments: NoteAttachment[] = [];
      if (Array.isArray(payload.newFilePaths)) {
        for (const sourcePath of payload.newFilePaths) {
          const added = this.copyAttachmentIntoNote(id, sourcePath);
          if (added) attachments.push(added);
        }
      }

      const created: NoteItem = {
        id,
        title: cleanTitle,
        description,
        pinned: Boolean(payload.pinned),
        attachments,
        createdAt: now,
        updatedAt: now,
        lastViewedAt: now,
      };
      this.notes.push(created);
      this.save();
      this.writeLog(`Created note "${created.title}"`, "info");
      return {
        success: true,
        note: { ...created, attachments: created.attachments.map((a) => ({ ...a })) },
        notes: this.listNotes(),
      };
    } catch (err) {
      return { success: false, notes: this.listNotes(), error: String(err) };
    }
  }

  public togglePin(
    id: string,
    pinned?: boolean,
  ): { success: boolean; note?: NoteItem; notes: NoteItem[] } {
    const note = this.notes.find((n) => n.id === id);
    if (!note) return { success: false, notes: this.listNotes() };
    note.pinned = typeof pinned === "boolean" ? pinned : !note.pinned;
    this.save();
    return {
      success: true,
      note: { ...note, attachments: note.attachments.map((a) => ({ ...a })) },
      notes: this.listNotes(),
    };
  }

  public markViewed(id: string): { success: boolean; notes: NoteItem[] } {
    const note = this.notes.find((n) => n.id === id);
    if (!note) return { success: false, notes: this.listNotes() };
    note.lastViewedAt = Date.now();
    this.save();
    return { success: true, notes: this.listNotes() };
  }

  public clearRecent(): { success: boolean; notes: NoteItem[] } {
    for (const n of this.notes) {
      n.lastViewedAt = null;
    }
    this.save();
    return { success: true, notes: this.listNotes() };
  }

  public deleteNote(id: string): { success: boolean; notes: NoteItem[] } {
    const idx = this.notes.findIndex((n) => n.id === id);
    if (idx === -1) return { success: false, notes: this.listNotes() };
    const [removed] = this.notes.splice(idx, 1);
    const noteDir = path.join(this.filesDir, removed.id);
    try {
      if (fs.existsSync(noteDir)) {
        fs.rmSync(noteDir, { recursive: true, force: true });
      }
    } catch (err) {
      this.writeLog(`Failed deleting note folder: ${String(err)}`, "warn");
    }
    this.save();
    this.writeLog(`Deleted note "${removed.title}"`, "info");
    return { success: true, notes: this.listNotes() };
  }

  public async openAttachment(
    noteId: string,
    attachmentId: string,
    reveal = false,
  ): Promise<{ success: boolean; error?: string }> {
    const note = this.notes.find((n) => n.id === noteId);
    const att = note?.attachments.find((a) => a.id === attachmentId);
    if (!att) return { success: false, error: "Attachment not found" };
    if (!fs.existsSync(att.storedPath)) {
      return { success: false, error: "File no longer exists on disk" };
    }
    try {
      if (reveal) {
        shell.showItemInFolder(att.storedPath);
        return { success: true };
      }
      const errMsg = await shell.openPath(att.storedPath);
      if (errMsg) return { success: false, error: errMsg };
      return { success: true };
    } catch (err) {
      return { success: false, error: String(err) };
    }
  }

  public async previewAttachment(
    noteId: string,
    attachmentId: string,
  ): Promise<{
    success: boolean;
    kind?: "text" | "image" | "unsupported";
    name?: string;
    mimeType?: string;
    content?: string;
    truncated?: boolean;
    error?: string;
  }> {
    const note = this.notes.find((n) => n.id === noteId);
    const att = note?.attachments.find((a) => a.id === attachmentId);
    if (!att) return { success: false, error: "Attachment not found" };
    if (!fs.existsSync(att.storedPath)) {
      return { success: false, error: "File no longer exists on disk" };
    }
    try {
      const ext = path.extname(att.name).toLowerCase();
      if (IMAGE_PREVIEW_MIMES.has(att.mimeType)) {
        const stat = await fs.promises.stat(att.storedPath);
        if (stat.size > MAX_IMAGE_PREVIEW_BYTES) {
          return {
            success: true,
            kind: "unsupported",
            name: att.name,
            mimeType: att.mimeType,
          };
        }
        const buf = await fs.promises.readFile(att.storedPath);
        return {
          success: true,
          kind: "image",
          name: att.name,
          mimeType: att.mimeType,
          content: `data:${att.mimeType};base64,${buf.toString("base64")}`,
        };
      }
      if (att.mimeType.startsWith("text/") || TEXT_PREVIEW_EXTENSIONS.has(ext)) {
        const stat = await fs.promises.stat(att.storedPath);
        const fd = await fs.promises.open(att.storedPath, "r");
        try {
          const readLen = Math.min(stat.size, MAX_TEXT_PREVIEW_BYTES);
          const buf = Buffer.alloc(readLen);
          await fd.read(buf, 0, readLen, 0);
          return {
            success: true,
            kind: "text",
            name: att.name,
            mimeType: att.mimeType,
            content: buf.toString("utf-8"),
            truncated: stat.size > MAX_TEXT_PREVIEW_BYTES,
          };
        } finally {
          await fd.close();
        }
      }
      return {
        success: true,
        kind: "unsupported",
        name: att.name,
        mimeType: att.mimeType,
      };
    } catch (err) {
      return { success: false, error: String(err) };
    }
  }

  private removeFileQuietly(filePath: string): void {
    try {
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // ignore
    }
  }
}
