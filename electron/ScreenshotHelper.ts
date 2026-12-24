import { app, nativeImage } from "electron";
import crypto from "node:crypto";
import { execFile } from "child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "util";
import { v4 as uuidv4 } from "uuid";

const execFileAsync = promisify(execFile);

export interface CompressedScreenshot {
  buffer: Buffer;
  base64: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  bytes: number;
  changeScore: number; // 0 = identical, higher = more visual change
  hash: string;
}

export class ScreenshotHelper {
  private screenshotQueue: string[] = [];
  private extraScreenshotQueue: string[] = [];
  private readonly MAX_SCREENSHOTS = 1;

  private readonly screenshotDir: string;
  private readonly extraScreenshotDir: string;

  private view: "initial" | "response" | "followup" = "initial";
  private lastThumbBytes: Buffer | null = null;

  constructor(view: "initial" | "response" | "followup" = "initial") {
    this.view = view;

    // Initialize directories
    this.screenshotDir = path.join(app.getPath("userData"), "screenshots");
    this.extraScreenshotDir = path.join(
      app.getPath("userData"),
      "extra_screenshots"
    );

    // Create directories if they don't exist
    if (!fs.existsSync(this.screenshotDir)) {
      fs.mkdirSync(this.screenshotDir);
    }
    if (!fs.existsSync(this.extraScreenshotDir)) {
      fs.mkdirSync(this.extraScreenshotDir);
    }
  }

  public getView(): "initial" | "response" | "followup" {
    return this.view;
  }

  public setView(view: "initial" | "response" | "followup"): void {
    this.view = view;
  }

  public getScreenshotQueue(): string[] {
    return this.screenshotQueue;
  }

  public getExtraScreenshotQueue(): string[] {
    return this.extraScreenshotQueue;
  }

  public clearQueues(): void {
    // Clear screenshotQueue
    this.screenshotQueue.forEach((screenshotPath) => {
      fs.unlink(screenshotPath, (err) => {
        if (err)
          console.error(`Error deleting screenshot at ${screenshotPath}:`, err);
      });
    });
    this.screenshotQueue = [];

    // Clear extraScreenshotQueue
    this.extraScreenshotQueue.forEach((screenshotPath) => {
      fs.unlink(screenshotPath, (err) => {
        if (err)
          console.error(
            `Error deleting extra screenshot at ${screenshotPath}:`,
            err
          );
      });
    });
    this.extraScreenshotQueue = [];
  }

  private async captureScreenshotMac(): Promise<Buffer> {
    const tmpPath = path.join(app.getPath("temp"), `${uuidv4()}.png`);
    // -x: mute shutter sound
    await execFileAsync("screencapture", ["-x", tmpPath]);
    const buffer = await fs.promises.readFile(tmpPath);
    await fs.promises.unlink(tmpPath).catch(() => {});
    return buffer;
  }

  /**
   * Capture screen and compress directly to a small JPEG using Electron's nativeImage.
   * For code/DSA snapshots: maxWidth=1440, quality=82 (~100-250 KB vs 3-8 MB Retina PNG).
   * For continuous watch: maxWidth=1024, quality=75 (~60-120 KB).
   */
  public async captureCompressedJpeg(options?: {
    maxWidth?: number;
    quality?: number;
  }): Promise<CompressedScreenshot> {
    const maxWidth = options?.maxWidth ?? 1440;
    const quality = options?.quality ?? 82;

    const rawPng =
      process.platform === "darwin"
        ? await this.captureScreenshotMac()
        : await this.captureScreenshotWindows();

    let img = nativeImage.createFromBuffer(rawPng);
    const size = img.getSize();
    if (size.width > maxWidth && maxWidth > 0) {
      const targetHeight = Math.round((size.height * maxWidth) / size.width);
      img = img.resize({
        width: maxWidth,
        height: targetHeight,
        quality: "good",
      });
    }

    const finalSize = img.getSize();
    const jpegBuffer = img.toJPEG(quality);
    const hash = crypto.createHash("sha1").update(jpegBuffer).digest("hex");

    // Fast visual change score using a tiny 32x18 raw thumbnail bitmap
    const thumb = img.resize({ width: 32, height: 18, quality: "good" });
    const thumbBytes = thumb.toBitmap();
    let changeScore = 100;
    if (this.lastThumbBytes && this.lastThumbBytes.length === thumbBytes.length) {
      let diffSum = 0;
      // Compare RGB bytes (step 4 to skip alpha)
      for (let i = 0; i < thumbBytes.length; i += 4) {
        diffSum +=
          Math.abs(thumbBytes[i] - this.lastThumbBytes[i]) +
          Math.abs(thumbBytes[i + 1] - this.lastThumbBytes[i + 1]) +
          Math.abs(thumbBytes[i + 2] - this.lastThumbBytes[i + 2]);
      }
      const pixelCount = thumbBytes.length / 4;
      changeScore = diffSum / (pixelCount * 3); // average per-channel delta (0..255)
    }
    this.lastThumbBytes = thumbBytes;

    return {
      buffer: jpegBuffer,
      base64: jpegBuffer.toString("base64"),
      mimeType: "image/jpeg",
      width: finalSize.width,
      height: finalSize.height,
      bytes: jpegBuffer.length,
      changeScore,
      hash,
    };
  }

  public resetChangeDetection(): void {
    this.lastThumbBytes = null;
  }

  private async captureScreenshotWindows(): Promise<Buffer> {
    // powershell native screenshot capability
    const tmpPath = path.join(app.getPath("temp"), `${uuidv4()}.png`);
    const script = `
      Add-Type -AssemblyName System.Windows.Forms
      Add-Type -AssemblyName System.Drawing
      $screen = [System.Windows.Forms.Screen]::PrimaryScreen
      $bitmap = New-Object System.Drawing.Bitmap $screen.Bounds.Width, $screen.Bounds.Height
      $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
      $graphics.CopyFromScreen($screen.Bounds.X, $screen.Bounds.Y, 0, 0, $bitmap.Size)
      $bitmap.Save('${tmpPath.replace(/\\/g, "\\\\")}')
      $graphics.Dispose()
      $bitmap.Dispose()
    `;
    await execFileAsync("powershell", ["-command", script]);
    const buffer = await fs.promises.readFile(tmpPath);
    await fs.promises.unlink(tmpPath);
    return buffer;
  }

  public async takeScreenshot(): Promise<string> {
    // Small delay to ensure any UI updates are complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    let screenshotPath = "";
    try {
      // Get screenshot buffer using native methods
      const screenshotBuffer =
        process.platform === "darwin"
          ? await this.captureScreenshotMac()
          : await this.captureScreenshotWindows();

      // Save and manage the screenshot based on current view
      if (this.view === "initial") {
        screenshotPath = path.join(this.screenshotDir, `${uuidv4()}.png`);
        await fs.promises.writeFile(screenshotPath, screenshotBuffer);
        this.screenshotQueue.push(screenshotPath);
        if (this.screenshotQueue.length > this.MAX_SCREENSHOTS) {
          const removedPath = this.screenshotQueue.shift();
          if (removedPath) {
            try {
              await fs.promises.unlink(removedPath);
            } catch (error) {
              console.error("Error removing old screenshot:", error);
            }
          }
        }
      } else {
        screenshotPath = path.join(this.extraScreenshotDir, `${uuidv4()}.png`);
        await fs.promises.writeFile(screenshotPath, screenshotBuffer);
        this.extraScreenshotQueue.push(screenshotPath);
        if (this.extraScreenshotQueue.length > this.MAX_SCREENSHOTS) {
          const removedPath = this.extraScreenshotQueue.shift();
          if (removedPath) {
            try {
              await fs.promises.unlink(removedPath);
            } catch (error) {
              console.error("Error removing old screenshot:", error);
            }
          }
        }
      }
    } catch (error) {
      console.error("Screenshot error:", error);
      throw error;
    }

    return screenshotPath;
  }

  public clearExtraScreenshotQueue(): void {
    // Clear extraScreenshotQueue
    this.extraScreenshotQueue.forEach((screenshotPath) => {
      fs.unlink(screenshotPath, (err) => {
        if (err)
          console.error(
            `Error deleting extra screenshot at ${screenshotPath}:`,
            err
          );
      });
    });
    this.extraScreenshotQueue = [];
  }

  public cleanupAllScreenshots(): void {
    try {
      // Clear both screenshot queues
      this.clearQueues();

      // Clean up all files in screenshot directories
      if (fs.existsSync(this.screenshotDir)) {
        const files = fs.readdirSync(this.screenshotDir);
        files.forEach((file) => {
          const filePath = path.join(this.screenshotDir, file);
          try {
            fs.unlinkSync(filePath);
          } catch (error) {
            console.error(`Error deleting screenshot file ${filePath}:`, error);
          }
        });
        console.log("Cleaned up all screenshots from main directory");
      }

      if (fs.existsSync(this.extraScreenshotDir)) {
        const files = fs.readdirSync(this.extraScreenshotDir);
        files.forEach((file) => {
          const filePath = path.join(this.extraScreenshotDir, file);
          try {
            fs.unlinkSync(filePath);
          } catch (error) {
            console.error(
              `Error deleting extra screenshot file ${filePath}:`,
              error
            );
          }
        });
        console.log("Cleaned up all screenshots from extra directory");
      }
    } catch (error) {
      console.error("Error cleaning up all screenshots:", error);
    }
  }
}
