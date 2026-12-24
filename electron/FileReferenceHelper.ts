import { app, dialog, nativeImage } from "electron";
import { execFile } from "child_process";
import { FileState, GoogleAIFileManager, type SingleRequestOptions } from "@google/generative-ai/server";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "util";
import { v4 as uuidv4 } from "uuid";

const execFileAsync = promisify(execFile);

export type ReferenceFileKind = "ref" | "cv" | "jd";

export interface ReferenceFile {
  id: string;
  name: string;
  kind?: ReferenceFileKind;
  localPath: string;
  uploadPath?: string; // Compressed copy stored in userData/ref-compressed (never modifies original)
  mimeType: string;
  size: number;
  originalSize?: number;
  compressed?: boolean;
  enabled: boolean; // Only sent with a request when explicitly toggled ON
  fileUri?: string;
  geminiFileName?: string;
  uploadedAt?: number;
  expiresAt?: number; // Gemini Files API keeps uploads for 48h
  lastSentToLiveAt?: number;
}

const MIME_MAP: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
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
};

const FILE_TTL_MS = 47 * 60 * 60 * 1000; // Re-upload slightly before 48h expiry

export class FileReferenceHelper {
  private files: ReferenceFile[] = [];
  private storePath: string;
  private compressedDir: string;
  private log?: (msg: string, level?: "info" | "warn" | "error" | "api") => void;

  constructor(
    log?: (msg: string, level?: "info" | "warn" | "error" | "api") => void,
  ) {
    this.log = log;
    this.storePath = path.join(app.getPath("userData"), "ref-files.json");
    this.compressedDir = path.join(app.getPath("userData"), "ref-compressed");
    fs.mkdirSync(this.compressedDir, { recursive: true });
    this.load();
  }

  private getEffectivePath(file: ReferenceFile): string {
    if (file.uploadPath && fs.existsSync(file.uploadPath)) {
      return file.uploadPath;
    }
    return file.localPath;
  }

  private resolveGhostscript(): string | null {
    if (process.platform === "darwin") {
      for (const candidate of ["/opt/homebrew/bin/gs", "/usr/local/bin/gs"]) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return null;
  }

  /**
   * Compress a copy of the attached file inside userData/ref-compressed/ (original is untouched).
   * - Images: resize longest edge <= 1440px, JPEG Q82 via Electron nativeImage
   * - JSON: minify valid JSON
   * - Text/Code/MD: normalize CRLF, trim trailing spaces, collapse 3+ blank lines
   * - PDF: uses Ghostscript (/ebook ~150dpi) if installed; otherwise keeps original selectable PDF
   */
  private async compressCopy(
    id: string,
    localPath: string,
    mimeType: string,
    originalSize: number,
  ): Promise<{
    uploadPath?: string;
    mimeType: string;
    size: number;
    compressed: boolean;
  }> {
    try {
      // 1. Images -> JPEG <= 1440px Q82
      if (mimeType.startsWith("image/")) {
        let img = nativeImage.createFromPath(localPath);
        if (!img.isEmpty()) {
          const sz = img.getSize();
          const maxEdge = 1440;
          if (sz.width > maxEdge || sz.height > maxEdge) {
            if (sz.width >= sz.height) {
              img = img.resize({
                width: maxEdge,
                height: Math.round((sz.height * maxEdge) / sz.width),
                quality: "good",
              });
            } else {
              img = img.resize({
                width: Math.round((sz.width * maxEdge) / sz.height),
                height: maxEdge,
                quality: "good",
              });
            }
          }
          const jpg = img.toJPEG(82);
          if (jpg.length > 0 && jpg.length < originalSize) {
            const outPath = path.join(this.compressedDir, `${id}.jpg`);
            await fs.promises.writeFile(outPath, jpg);
            return {
              uploadPath: outPath,
              mimeType: "image/jpeg",
              size: jpg.length,
              compressed: true,
            };
          }
        }
      }

      // 2. JSON -> minified
      if (mimeType === "application/json") {
        const raw = await fs.promises.readFile(localPath, "utf-8");
        const min = JSON.stringify(JSON.parse(raw));
        const buf = Buffer.from(min, "utf-8");
        if (buf.length < originalSize) {
          const outPath = path.join(this.compressedDir, `${id}.json`);
          await fs.promises.writeFile(outPath, buf);
          return {
            uploadPath: outPath,
            mimeType,
            size: buf.length,
            compressed: true,
          };
        }
      }

      // 3. Text / Code / Markdown -> trim trailing spaces & collapse excess blank lines
      if (mimeType.startsWith("text/")) {
        const raw = await fs.promises.readFile(localPath, "utf-8");
        const cleaned = raw
          .replace(/\r\n/g, "\n")
          .split("\n")
          .map((line) => line.replace(/[ \t]+$/g, ""))
          .join("\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim();
        const buf = Buffer.from(cleaned, "utf-8");
        if (buf.length > 0 && buf.length < originalSize) {
          const ext = path.extname(localPath) || ".txt";
          const outPath = path.join(this.compressedDir, `${id}${ext}`);
          await fs.promises.writeFile(outPath, buf);
          return {
            uploadPath: outPath,
            mimeType,
            size: buf.length,
            compressed: true,
          };
        }
      }

      // 4. PDF -> optional Ghostscript compression if installed
      if (mimeType === "application/pdf") {
        const gsPath = this.resolveGhostscript();
        if (gsPath) {
          const outPath = path.join(this.compressedDir, `${id}.pdf`);
          await execFileAsync(gsPath, [
            "-sDEVICE=pdfwrite",
            "-dCompatibilityLevel=1.4",
            "-dPDFSETTINGS=/ebook",
            "-dNOPAUSE",
            "-dQUIET",
            "-dBATCH",
            `-sOutputFile=${outPath}`,
            localPath,
          ]);
          if (fs.existsSync(outPath)) {
            const st = fs.statSync(outPath);
            if (st.size > 0 && st.size < originalSize) {
              return {
                uploadPath: outPath,
                mimeType,
                size: st.size,
                compressed: true,
              };
            }
            await fs.promises.unlink(outPath).catch(() => {});
          }
        } else if (originalSize > 2 * 1024 * 1024) {
          this.writeLog(
            `PDF "${path.basename(localPath)}" kept uncompressed (${Math.round(originalSize / 1024)} KB). Install Ghostscript (brew install ghostscript) to shrink large PDFs automatically.`,
            "info",
          );
        }
      }
    } catch (err: any) {
      this.writeLog(
        `Compression skipped for "${path.basename(localPath)}": ${err.message || err}`,
        "warn",
      );
    }

    return { mimeType, size: originalSize, compressed: false };
  }

  private writeLog(msg: string, level: "info" | "warn" | "error" | "api" = "api") {
    if (this.log) this.log(`[Files] ${msg}`, level);
    else console.log(`[Files] ${msg}`);
  }

  private load(): void {
    try {
      if (fs.existsSync(this.storePath)) {
        const raw = fs.readFileSync(this.storePath, "utf-8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.files = parsed.filter((f) => f && f.localPath && fs.existsSync(f.localPath));
        }
      }
    } catch (e) {
      console.error("Failed to load ref-files.json:", e);
      this.files = [];
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      fs.writeFileSync(
        this.storePath,
        JSON.stringify(this.files, null, 2),
        "utf-8",
      );
    } catch (e) {
      console.error("Failed to save ref-files.json:", e);
    }
  }

  private detectMimeType(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    return MIME_MAP[ext] || "text/plain";
  }

  public listFiles(): ReferenceFile[] {
    return this.files.map((f) => ({ ...f }));
  }

  public getEnabledCount(): number {
    return this.files.filter((f) => f.enabled).length;
  }

  private inferKind(fileName: string, explicitKind?: ReferenceFileKind): ReferenceFileKind {
    if (explicitKind) return explicitKind;
    const lower = fileName.toLowerCase();
    if (/\b(jd|job[-_ ]?desc|job[-_ ]?description|role[-_ ]?spec)\b/.test(lower)) {
      return "jd";
    }
    if (/\b(cv|resume|curriculum)\b/.test(lower)) {
      return "cv";
    }
    return "ref";
  }

  public setFileKind(
    id: string,
    kind: ReferenceFileKind,
  ): { success: boolean; files: ReferenceFile[] } {
    const file = this.files.find((f) => f.id === id);
    if (!file) return { success: false, files: this.listFiles() };
    file.kind = kind;
    this.save();
    this.writeLog(`Tagged "${file.name}" as ${kind.toUpperCase()}`, "info");
    return { success: true, files: this.listFiles() };
  }

  public async pickAndAddFiles(defaultKind?: ReferenceFileKind): Promise<{
    success: boolean;
    files: ReferenceFile[];
    error?: string;
  }> {
    try {
      const dialogTitle =
        defaultKind === "jd"
          ? "Upload Job Description (PDF, Image, TXT, MD)"
          : defaultKind === "cv"
            ? "Upload Resume / CV (PDF, Image, TXT, MD)"
            : "Add Reference Files (PDF, Image, Code, Notes)";
      const result = await dialog.showOpenDialog({
        title: dialogTitle,
        properties: ["openFile", "multiSelections"],
        filters: [
          {
            name: "Reference Files",
            extensions: [
              "pdf",
              "png",
              "jpg",
              "jpeg",
              "webp",
              "heic",
              "txt",
              "md",
              "csv",
              "json",
              "java",
              "py",
              "js",
              "ts",
              "tsx",
              "jsx",
              "sql",
              "cpp",
              "c",
              "go",
              "rs",
              "yaml",
              "yml",
              "html",
              "css",
            ],
          },
          { name: "All Files", extensions: ["*"] },
        ],
      });

      if (result.canceled || result.filePaths.length === 0) {
        return { success: true, files: this.listFiles() };
      }

      for (const filePath of result.filePaths) {
        if (this.files.some((f) => f.localPath === filePath)) continue;
        const stat = fs.statSync(filePath);
        const id = uuidv4();
        const detectedMime = this.detectMimeType(filePath);
        const comp = await this.compressCopy(
          id,
          filePath,
          detectedMime,
          stat.size,
        );
        const fileName = path.basename(filePath);
        const kind = this.inferKind(fileName, defaultKind);
        const item: ReferenceFile = {
          id,
          name: fileName,
          kind,
          localPath: filePath,
          uploadPath: comp.uploadPath,
          mimeType: comp.mimeType,
          size: comp.size,
          originalSize: stat.size,
          compressed: comp.compressed,
          // Default OFF so files are NOT sent with every request unless explicitly enabled
          enabled: false,
        };
        this.files.push(item);
        const sizeNote = comp.compressed
          ? `${Math.max(1, Math.round(stat.size / 1024))} KB -> ${Math.max(1, Math.round(comp.size / 1024))} KB compressed`
          : `${Math.max(1, Math.round(comp.size / 1024))} KB`;
        this.writeLog(`Added [${kind.toUpperCase()}] "${item.name}" (${sizeNote}, off by default)`, "info");
      }

      this.save();
      return { success: true, files: this.listFiles() };
    } catch (error: any) {
      return {
        success: false,
        files: this.listFiles(),
        error: error.message || String(error),
      };
    }
  }

  public toggleFile(
    id: string,
    enabled?: boolean,
  ): { success: boolean; files: ReferenceFile[] } {
    const file = this.files.find((f) => f.id === id);
    if (!file) return { success: false, files: this.listFiles() };
    file.enabled = typeof enabled === "boolean" ? enabled : !file.enabled;
    this.save();
    return { success: true, files: this.listFiles() };
  }

  public async removeFile(
    id: string,
    apiKey?: string,
  ): Promise<{ success: boolean; files: ReferenceFile[] }> {
    const idx = this.files.findIndex((f) => f.id === id);
    if (idx === -1) return { success: false, files: this.listFiles() };

    const [removed] = this.files.splice(idx, 1);
    this.save();

    if (removed.uploadPath && fs.existsSync(removed.uploadPath)) {
      await fs.promises.unlink(removed.uploadPath).catch(() => {});
    }

    if (removed.geminiFileName && apiKey) {
      try {
        const manager = new GoogleAIFileManager(apiKey);
        await manager.deleteFile(removed.geminiFileName);
        this.writeLog(`Deleted remote Gemini file "${removed.name}"`, "info");
      } catch {
        // Non-fatal (may already be expired)
      }
    }
    return { success: true, files: this.listFiles() };
  }

  private async ensureUploaded(
    file: ReferenceFile,
    apiKey: string,
    signal?: AbortSignal,
  ): Promise<{ fileUri: string; mimeType: string }> {
    const isFresh =
      Boolean(file.fileUri) &&
      Boolean(file.expiresAt) &&
      (file.expiresAt || 0) > Date.now();

    if (isFresh && file.fileUri) {
      return { fileUri: file.fileUri, mimeType: file.mimeType };
    }

    const targetPath = this.getEffectivePath(file);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`Reference file missing on disk: ${targetPath}`);
    }

    this.writeLog(`Uploading "${file.name}" (${Math.max(1, Math.round(file.size / 1024))} KB) once to Gemini Files API (48h cache)...`);
    signal?.throwIfAborted();
    const options: SingleRequestOptions = { signal };
    const manager = new GoogleAIFileManager(apiKey, options);
    const uploadRes = await manager.uploadFile(targetPath, {
      mimeType: file.mimeType,
      displayName: file.name,
    });

    signal?.throwIfAborted();
    let remote = uploadRes.file;
    // Wait briefly if PDF/media is still processing
    let attempts = 0;
    while (remote.state === FileState.PROCESSING && attempts < 15) {
      await delay(1500, undefined, { signal });
      remote = await manager.getFile(remote.name);
      signal?.throwIfAborted();
      attempts++;
    }

    if (remote.state === FileState.FAILED) {
      throw new Error(`Gemini failed to process "${file.name}"`);
    }

    file.fileUri = remote.uri;
    file.geminiFileName = remote.name;
    file.uploadedAt = Date.now();
    file.expiresAt = Date.now() + FILE_TTL_MS;
    this.save();
    this.writeLog(`Cached "${file.name}" URI (valid ~48h, zero re-uploads)`);

    return { fileUri: remote.uri, mimeType: file.mimeType };
  }

  /**
   * Returns Gemini `fileData` parts ONLY for explicitly enabled files.
   * Uploads each file ONCE and reuses its URI for up to 48 hours.
   */
  public async getEnabledFileParts(apiKey: string, signal?: AbortSignal): Promise<{
    parts: Array<{ fileData: { fileUri: string; mimeType: string } }>;
    names: string[];
  }> {
    const enabled = this.files.filter((f) => f.enabled);
    if (enabled.length === 0) return { parts: [], names: [] };

    const parts: Array<{ fileData: { fileUri: string; mimeType: string } }> = [];
    const names: string[] = [];

    for (const file of enabled) {
      try {
        signal?.throwIfAborted();
        const ref = await this.ensureUploaded(file, apiKey, signal);
        parts.push({ fileData: ref });
        names.push(file.name);
      } catch (err: any) {
        signal?.throwIfAborted();
        this.writeLog(
          `[ERROR] Could not attach "${file.name}": ${err.message || err}`,
          "error",
        );
      }
    }

    return { parts, names };
  }

  public markSentToLive(id: string): void {
    const file = this.files.find((f) => f.id === id);
    if (!file) return;
    file.lastSentToLiveAt = Date.now();
    this.save();
  }

  private getContextLabel(file: ReferenceFile, fallback: string): string {
    const k = file.kind || this.inferKind(file.name);
    if (k === "jd") {
      return `[Job Description (JD): ${file.name}]\nTailor technical depth, terminology, architecture choices, and CV project highlights to match this role's requirements:`;
    }
    if (k === "cv") {
      return `[Candidate Resume/CV: ${file.name}]\nAnswer CV, intro, experience, and project questions in first person ("I"/"my") strictly using these real facts (never invent metrics):`;
    }
    return `[${fallback}: ${file.name}]\nKeep this document in session context and reference it only when relevant to upcoming interview questions:`;
  }

  /**
   * Extract PDF text using built-in macOS PDFKit (via JXA), falling back to
   * rendered JPEG page images for scanned / image-only PDFs because Gemini Live
   * `clientContent` rejects `application/pdf` (only audio, image, and text are accepted).
   */
  private async extractPdfForLive(
    pdfPath: string,
    file: ReferenceFile,
  ): Promise<{ parts: any[]; note: string }> {
    const fileName = file.name;
    const header = this.getContextLabel(file, "Reference PDF");
    const jxaExtractText = `
      function run(argv) {
        ObjC.import("PDFKit");
        ObjC.import("Foundation");
        const url = $.NSURL.fileURLWithPath(argv[0]);
        const doc = $.PDFDocument.alloc.initWithURL(url);
        if (!doc || doc.isNil()) return JSON.stringify({ error: "Cannot open PDF" });
        const text = ObjC.unwrap(doc.string) || "";
        return JSON.stringify({ pages: Number(doc.pageCount), text: text });
      }
    `;

    // 1. Try macOS PDFKit text extraction first (smallest & fastest for Live context)
    if (process.platform === "darwin") {
      try {
        const { stdout } = await execFileAsync(
          "/usr/bin/osascript",
          ["-l", "JavaScript", "-e", jxaExtractText, pdfPath],
          { timeout: 15000, maxBuffer: 10 * 1024 * 1024 },
        );
        const parsed = JSON.parse(stdout.trim());
        if (!parsed.error && typeof parsed.text === "string") {
          const cleaned = parsed.text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
          if (cleaned.length >= 30) {
            const clipped = cleaned.slice(0, 40000);
            return {
              note: `extracted text (${clipped.length} chars, ${parsed.pages || 1} page${parsed.pages === 1 ? "" : "s"})`,
              parts: [
                {
                  text: `${header}\n\n${clipped}`,
                },
              ],
            };
          }
        }
      } catch (err: any) {
        this.writeLog(
          `PDFKit text extraction failed for "${fileName}", trying fallback: ${err?.message || err}`,
          "error",
        );
      }
    }

    // 2. Fallback to pdftotext if installed
    for (const bin of ["/opt/homebrew/bin/pdftotext", "/usr/local/bin/pdftotext", "pdftotext"]) {
      try {
        const { stdout } = await execFileAsync(bin, ["-layout", pdfPath, "-"], {
          timeout: 15000,
          maxBuffer: 10 * 1024 * 1024,
        });
        const cleaned = stdout.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
        if (cleaned.length >= 30) {
          const clipped = cleaned.slice(0, 40000);
          return {
            note: `extracted text via pdftotext (${clipped.length} chars)`,
            parts: [
              {
                text: `${header}\n\n${clipped}`,
              },
            ],
          };
        }
      } catch {
        // try next fallback
      }
    }

    // 3. Scanned / image-only PDF fallback: render up to first 3 pages as JPEG via PDFKit
    if (process.platform === "darwin") {
      const jxaRenderPages = `
        function run(argv) {
          ObjC.import("PDFKit");
          ObjC.import("AppKit");
          ObjC.import("Foundation");
          const url = $.NSURL.fileURLWithPath(argv[0]);
          const doc = $.PDFDocument.alloc.initWithURL(url);
          if (!doc || doc.isNil()) return JSON.stringify({ error: "Cannot open PDF" });
          const total = Number(doc.pageCount);
          const count = Math.min(total, 3);
          const images = [];
          for (let i = 0; i < count; i++) {
            const page = doc.pageAtIndex(i);
            const bounds = page.boundsForBox($.kPDFDisplayBoxMediaBox);
            const w = Math.max(1, bounds.size.width);
            const h = Math.max(1, bounds.size.height);
            const scale = Math.min(2, Math.max(1, 1024 / w));
            const targetSize = $.NSMakeSize(Math.round(w * scale), Math.round(h * scale));
            const img = page.thumbnailOfSizeForBox(targetSize, $.kPDFDisplayBoxMediaBox);
            const rep = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
            const props = $.NSDictionary.dictionaryWithObjectForKey($(0.78), $.NSImageCompressionFactor);
            const jpeg = rep.representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG, props);
            images.push(ObjC.unwrap(jpeg.base64EncodedStringWithOptions(0)));
          }
          return JSON.stringify({ totalPages: total, images: images });
        }
      `;
      const { stdout } = await execFileAsync(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", jxaRenderPages, pdfPath],
        { timeout: 20000, maxBuffer: 25 * 1024 * 1024 },
      );
      const parsed = JSON.parse(stdout.trim());
      if (!parsed.error && Array.isArray(parsed.images) && parsed.images.length > 0) {
        const parts: any[] = parsed.images.map((data: string) => ({
          inlineData: { mimeType: "image/jpeg", data },
        }));
        parts.push({
          text: `${header} (rendered ${parsed.images.length}/${parsed.totalPages} page(s))`,
        });
        return {
          note: `rendered ${parsed.images.length}/${parsed.totalPages} page image(s) for scanned PDF`,
          parts,
        };
      }
    }

    throw new Error(
      `Could not extract text or render JPEG pages from "${fileName}". Gemini Live only accepts audio, image, and text in clientContent.`,
    );
  }

  /**
   * Returns compact text for enabled CV / JD files so Gemini Live can keep them
   * pinned SEPARATELY inside `systemInstruction` (immune to slidingWindow eviction).
   */
  public async getPinnedDocsForLive(): Promise<
    Array<{ id: string; name: string; kind: ReferenceFileKind; text: string }>
  > {
    const out: Array<{
      id: string;
      name: string;
      kind: ReferenceFileKind;
      text: string;
    }> = [];
    for (const file of this.files) {
      const kind = file.kind || this.inferKind(file.name);
      if (!file.enabled || (kind !== "cv" && kind !== "jd")) continue;
      const targetPath = this.getEffectivePath(file);
      if (!fs.existsSync(targetPath)) continue;
      try {
        if (
          file.mimeType.startsWith("text/") ||
          file.mimeType === "application/json"
        ) {
          const text = fs.readFileSync(targetPath, "utf-8").trim().slice(0, 4500);
          if (text) out.push({ id: file.id, name: file.name, kind, text });
        } else if (file.mimeType === "application/pdf") {
          const converted = await this.extractPdfForLive(targetPath, file);
          const raw = converted.parts.find((p) => typeof p.text === "string")?.text || "";
          // Strip header line added by extractPdfForLive so systemInstruction stays concise
          const splitIdx = raw.indexOf("\n\n");
          const body = (splitIdx >= 0 ? raw.slice(splitIdx + 2) : raw)
            .trim()
            .slice(0, 4500);
          if (body && !body.includes("rendered ")) {
            out.push({ id: file.id, name: file.name, kind, text: body });
          }
        }
      } catch (err: any) {
        this.writeLog(
          `Could not pin ${kind.toUpperCase()} "${file.name}" for Live: ${err?.message || err}`,
          "error",
        );
      }
    }
    return out;
  }

  /**
   * Build lightweight inline/text parts for one-time injection into Gemini Live
   * (so it stays in the active Live session without being re-sent with every request).
   * Note: Gemini Live `clientContent` only accepts audio, image, and text (NOT application/pdf).
   */
  public async getLivePartsForFile(
    id: string,
  ): Promise<{
    success: boolean;
    name?: string;
    kind?: ReferenceFileKind;
    extractedText?: string;
    parts?: any[];
    note?: string;
    error?: string;
  }> {
    const file = this.files.find((f) => f.id === id);
    if (!file) return { success: false, error: "File not found" };
    const targetPath = this.getEffectivePath(file);
    if (!fs.existsSync(targetPath)) {
      return { success: false, error: `Missing file: ${targetPath}` };
    }

    try {
      if (file.mimeType.startsWith("text/") || file.mimeType === "application/json") {
        const text = fs.readFileSync(targetPath, "utf-8").slice(0, 40000);
        const header = this.getContextLabel(file, "Reference File");
        const kind = file.kind || this.inferKind(file.name);
        return {
          success: true,
          name: file.name,
          kind,
          extractedText: text.slice(0, 4500),
          note: `text (${text.length} chars)`,
          parts: [
            {
              text: `${header}\n\n${text}`,
            },
          ],
        };
      }

      if (file.mimeType === "application/pdf") {
        const converted = await this.extractPdfForLive(targetPath, file);
        const kind = file.kind || this.inferKind(file.name);
        const extractedText = converted.parts.find((p) => typeof p.text === "string")?.text?.slice(0, 4500);
        this.writeLog(
          `Prepared PDF "${file.name}" for Gemini Live (${converted.note})`,
          "info",
        );
        return {
          success: true,
          name: file.name,
          kind,
          extractedText,
          note: converted.note,
          parts: converted.parts,
        };
      }

      if (file.mimeType.startsWith("image/")) {
        if (file.size > 10 * 1024 * 1024) {
          return {
            success: false,
            error: `"${file.name}" exceeds 10 MB for listening mode. Use One-Shot AI mode (File: ON) for large images.`,
          };
        }
        const b64 = fs.readFileSync(targetPath).toString("base64");
        const header = this.getContextLabel(file, "Reference Image");
        return {
          success: true,
          name: file.name,
          note: `image (${Math.max(1, Math.round(file.size / 1024))} KB)`,
          parts: [
            {
              inlineData: {
                mimeType: file.mimeType,
                data: b64,
              },
            },
            {
              text: header,
            },
          ],
        };
      }

      return {
        success: false,
        error: `Unsupported file type (${file.mimeType}) for Gemini Live. Live accepts text, images, and PDFs (auto-converted to text/images).`,
      };
    } catch (error: any) {
      return { success: false, error: error.message || String(error) };
    }
  }
}
