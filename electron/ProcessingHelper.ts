import { GoogleGenerativeAI } from "@google/generative-ai";
import { IProcessingHelperDeps } from "./main";
import { ScreenshotHelper } from "./ScreenshotHelper";
import fs from "node:fs";
import process from "process";

export class ProcessingHelper {
  private deps: IProcessingHelperDeps;
  private screenshotHelper: ScreenshotHelper;
  private isCurrentlyProcessing: boolean = false;

  constructor(deps: IProcessingHelperDeps) {
    this.deps = deps;
    this.screenshotHelper = deps.getScreenshotHelper();
  }

  public async processScreenshots(): Promise<void> {
    if (this.isCurrentlyProcessing) {
      console.log("Processing already in progress. Skipping duplicate call.");
      return;
    }

    this.isCurrentlyProcessing = true;
    const mainWindow = this.deps.getMainWindow();
    if (!mainWindow) return;

    try {
      const view = this.deps.getView();
      console.log("Processing screenshots in view:", view);

      if (view === "initial") {
        mainWindow.webContents.send(this.deps.PROCESSING_EVENTS.INITIAL_START);
        const screenshotQueue = this.screenshotHelper.getScreenshotQueue();
        console.log("Processing main queue screenshots:", screenshotQueue);
        try {
          const screenshots = await Promise.all(
            screenshotQueue.map(async (path) => ({
              path,
              data: fs.readFileSync(path).toString("base64"),
            }))
          );

          const result = await this.processScreenshotsHelper(screenshots);

          if (!result.success) {
            console.log("Processing failed:", result.error);
            if (result.error?.includes("API key not found")) {
              mainWindow.webContents.send(
                this.deps.PROCESSING_EVENTS.INITIAL_RESPONSE_ERROR,
                "API key not found. Please set your API key in settings."
              );
            } else {
              mainWindow.webContents.send(
                this.deps.PROCESSING_EVENTS.INITIAL_RESPONSE_ERROR,
                result.error
              );
            }
            console.log("Resetting view to queue due to error");
            this.deps.setView("initial");
            return;
          }

          console.log("Setting view to response after successful processing");
          mainWindow.webContents.send(
            this.deps.PROCESSING_EVENTS.RESPONSE_SUCCESS,
            { response: result.data }
          );
          this.deps.setView("response");
        } catch (error: any) {
          console.error("Processing error:", error);
          mainWindow.webContents.send(
            this.deps.PROCESSING_EVENTS.INITIAL_RESPONSE_ERROR,
            error.message || "Server error. Please try again."
          );
          console.log("Resetting view to queue due to error");
          this.deps.setView("initial");
        }
      } else {
        const extraScreenshotQueue =
          this.screenshotHelper.getExtraScreenshotQueue();
        console.log(
          "Processing extra queue screenshots:",
          extraScreenshotQueue
        );
        mainWindow.webContents.send(
          this.deps.PROCESSING_EVENTS.FOLLOW_UP_START
        );

        try {
          const screenshots = await Promise.all(
            [
              ...this.screenshotHelper.getScreenshotQueue(),
              ...extraScreenshotQueue,
            ].map(async (path) => ({
              path,
              data: fs.readFileSync(path).toString("base64"),
            }))
          );
          console.log(
            "Combined screenshots for processing:",
            screenshots.map((s) => s.path)
          );

          const result = await this.processExtraScreenshotsHelper(screenshots);

          if (result.success) {
            this.deps.setHasFollowedUp(true);
            mainWindow.webContents.send(
              this.deps.PROCESSING_EVENTS.FOLLOW_UP_SUCCESS,
              { response: result.data }
            );
          } else {
            mainWindow.webContents.send(
              this.deps.PROCESSING_EVENTS.FOLLOW_UP_ERROR,
              result.error
            );
          }
        } catch (error: any) {
          mainWindow.webContents.send(
            this.deps.PROCESSING_EVENTS.FOLLOW_UP_ERROR,
            error.message
          );
        }
      }
    } finally {
      this.isCurrentlyProcessing = false;
      console.log("Processing finished. Resetting isCurrentlyProcessing flag.");
    }
  }

  private async processScreenshotsHelper(
    screenshots: Array<{ path: string; data: string }>
  ) {
    const MAX_RETRIES = 0;
    let retryCount = 0;

    while (retryCount <= MAX_RETRIES) {
      try {
        const imageDataList = screenshots.map((screenshot) => screenshot.data);
        const mainWindow = this.deps.getMainWindow();

        const provider = process.env.API_PROVIDER || "gemini";
        const apiKey = process.env.API_KEY;

        const model = await this.deps.getConfiguredModel();

        if (!apiKey) {
          throw new Error(
            "API key not found. Please configure it in settings."
          );
        }

        console.log(
          `Processing screenshots with provider: ${provider}, model: ${model}`
        );

        const base64Images = imageDataList.map((data) => data);

        if (mainWindow) {
          const responseResult = await this.generateResponseWithImages(
            base64Images,
            apiKey,
            model
          );

          if (responseResult.success) {
            this.screenshotHelper.clearExtraScreenshotQueue();
            mainWindow.webContents.send(
              this.deps.PROCESSING_EVENTS.RESPONSE_SUCCESS,
              { response: responseResult.data }
            );
            return { success: true, data: responseResult.data };
          } else {
            throw new Error(
              responseResult.error || "Failed to generate response"
            );
          }
        }
      } catch (error: any) {
        console.error("Processing error details:", {
          message: error.message,
          code: error.code,
          response: error.response?.data,
          retryCount,
        });

        if (retryCount >= MAX_RETRIES) {
          return { success: false, error: error.message };
        }
        retryCount++;
      }
    }

    return {
      success: false,
      error: "Failed to process after multiple attempts. Please try again.",
    };
  }

  private async generateResponseWithImages(
    base64Images: string[],
    apiKey: string,
    model: string
  ) {
    try {
      const genAI = new GoogleGenerativeAI(apiKey);
      const geminiModelId = model.startsWith("gemini-")
        ? `models/${model}`
        : model;

      const thinkingLevel = process.env.THINKING_LEVEL || "low";
      const isGemini3 = model.includes("gemini-3");

      const modelConfig: any = { model: geminiModelId };

      // Add thinking level only for Gemini 3 models
      if (isGemini3) {
        modelConfig.generationConfig = {
          thinkingConfig: {
            thinkingLevel: thinkingLevel,
          },
        };
      }

      const geminiModel = genAI.getGenerativeModel(modelConfig);

      const imageParts = base64Images.map((data) => ({
        inlineData: {
          mimeType: "image/png",
          data: data,
        },
      }));

      const contentParts = [...imageParts];
      console.log(`Images added to contentParts: ${imageParts.length}`);

      const audioHelper = this.deps.getAudioHelper();
      let hasAudioInstructions = false;

      if (audioHelper) {
        const recordingStatus = audioHelper.getRecordingStatus();
        if (recordingStatus.isRecording && recordingStatus.recording) {
          try {
            const audioFilePath =
              await audioHelper.saveCurrentRecordingForProcessing();
            if (audioFilePath) {
              const audioBase64 = await audioHelper.getAudioBase64(
                audioFilePath
              );
              if (audioBase64) {
                hasAudioInstructions = true;
                console.log(
                  `Audio data available - Base64 length: ${audioBase64.length} characters`
                );

                contentParts.push({
                  inlineData: {
                    mimeType: "audio/wav",
                    data: audioBase64,
                  },
                });

                console.log(`Audio added to contentParts as multimodal input`);
                console.log(
                  `Total contentParts: ${contentParts.length} (${imageParts.length} images + 1 audio)`
                );
              } else {
                console.log(`Audio file found but Base64 conversion failed`);
              }
            } else {
              console.log(`No audio file path available`);
            }
          } catch (error) {
            console.error("Error getting audio data for prompt:", error);
          }
        } else {
          console.log(`No audio recording available`);
        }
      } else {
        console.log(`Audio helper not available`);
      }

      const promptLines = [];

      if (hasAudioInstructions) {
        const recordingStatus = audioHelper!.getRecordingStatus();
        const recordingModeText =
          recordingStatus.recording!.recordingMode === "mixed"
            ? "both system audio and microphone input"
            : recordingStatus.recording!.recordingMode === "microphone-only"
            ? "microphone input only"
            : "system audio only";

        promptLines.push(
          `You are a helpful assistant. Look at the images and listen to the audio. Do what the user asks in a clear and simple way.`,
          ``,
          `## Audio Instructions`,
          ``,
          `You have ${Math.round(
            (recordingStatus.recording!.duration || 0) / 1000
          )} seconds of audio (${recordingModeText}). Focus on the latest instructions.`,
          ``,
          `**Important rules:**`,
          `1. Focus on the most recent audio first.`,
          `2. If some words are unclear, use the images to guess the meaning.`,
          `3. Try to complete the task, not just describe it.`,
          `4. Keep the answer short, direct, and easy to follow.`,
          `5. Use what you see in the images to make better choices.`,
          `6. If the request is about a concept or algorithm, explain it simply and completely.`,
          ``,
          `**When the request is about a concept or algorithm, include:**`,
          `- A short, clear definition`,
          `- How it works (the main idea)`,
          `- A few simple examples`,
          `- Real‑world uses`,
          `- Performance: time and space complexity`,
          `- Edge cases and trade‑offs`,
          `- Related ideas and patterns`,
          `- Best practices`,
          `- Common interview follow‑ups`,
          ``,
          `If audio has multiple requests, do the latest ones first. If pronunciation is unclear, use the visual context to interpret it.`,
          ``
        );
      } else {
        promptLines.push(
          `You are a helpful assistant. Look at the images and give clear, useful help in simple words.`,
          ``,
          `## Visual Task`,
          ``,
          `No audio was provided. Use only what you see to help the user.`,
          ``,
          `**Approach:**`,
          `1. Understand what the image shows (code, UI, document, etc.).`,
          `2. Guess what the user likely needs right now.`,
          `3. Be proactive: suggest fixes, improvements, or explanations.`,
          `4. Give practical, step‑by‑step help over long descriptions.`,
          `5. If this is a learning topic, explain it simply and fully.`,
          ``,
          `**When the image is about a concept or algorithm, include:**`,
          `- A short, clear definition`,
          `- How it works (the main idea)`,
          `- A few simple examples`,
          `- Real‑world uses`,
          `- Performance: time and space complexity`,
          `- Edge cases and trade‑offs`,
          `- Related ideas and patterns`,
          `- Best practices`,
          `- Common interview follow‑ups`,
          ``
        );
      }

      promptLines.push(
        `---`,
        `Your response MUST use this same structure (Markdown):`,
        ``,
        `# Analysis`,
        hasAudioInstructions
          ? `**Context:** In one or two lines, say what you heard in the audio (if any part was unclear, say how you inferred it) and what you see in the images.`
          : `**Context:** In one or two lines, say what you see in the images and what is most helpful to do now.`,
        ``,
        `# Solution`,
        `**For Educational/Concept Questions:**`,
        `- **Core Idea:** Short, clear definition`,
        `- **How It Works:** Main steps or mechanism`,
        `- **Examples:** Simple, focused examples`,
        `- **Real‑World Use:** Where this is used`,
        `- **Performance & Trade‑offs:** Time/space complexity, limits, alternatives`,
        `- **Best Practices:** What to prefer and avoid`,
        `- **Interview Notes:** Common follow‑ups`,
        ``,
        `**For Implementation Tasks:**`,
        hasAudioInstructions
          ? `Follow the audio. If something was unclear, state your best guess and proceed. Give the direct fix or steps in plain language.`
          : `Give the direct fix or steps based on the images. Keep it short and actionable.`,
        ``,
        `**Explain like you would to a teammate:**`,
        `- Use simple words`,
        `- Call out edge cases and pitfalls`,
        `- Mention production concerns when relevant`,
        `- Link ideas to known patterns when useful`,
        ``,
        `# Implementation`,
        `Provide TWO code blocks:`,
        `- **Brute Force Version:** A straightforward solution (clearly labeled)`,
        `- **Optimized Version:** A faster/better solution (clearly labeled)`,
        `- Use \`\`\`language\ncode\n\`\`\` for each block`,
        ``,
        `## Change Log (Brute ➝ Optimized)`,
        `- **What Changed:** List the key differences`,
        `- **Why It Changed:** Explain the reason (performance, memory, readability)`,
        `- **Impact:** Note time/space complexity improvement and trade‑offs`,
        ``,
        `# Key Takeaways`,
        hasAudioInstructions
          ? `**If Educational:** List the main ideas in plain words, including time/space complexity and edge cases. **If Implementation:** Summarize what you changed and why it helps.`
          : `**If Educational:** List the main ideas in plain words, including time/space complexity and edge cases. **If Implementation:** Summarize what you changed and why it helps.`,
        ``,
        `---`,
        hasAudioInstructions
          ? `Reminder: Prefer recent audio, be clear about any assumptions, and keep it concise.`
          : `Reminder: Be proactive, helpful, and concise.`,
        `CODE FORMATTING: Use ONLY \`\`\` WITH the language specifier for all code blocks.`
      );
      const prompt = promptLines.join("\n");

      let responseText = "";
      const mainWindow = this.deps.getMainWindow();

      try {
        const result = await geminiModel.generateContentStream([
          prompt,
          ...contentParts,
        ]);

        let accumulatedText = "";
        for await (const chunk of result.stream) {
          const chunkText = chunk.text();
          accumulatedText += chunkText;

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send(
              this.deps.PROCESSING_EVENTS.RESPONSE_CHUNK,
              { response: accumulatedText }
            );
          }
        }

        responseText = accumulatedText;

        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(
            this.deps.PROCESSING_EVENTS.RESPONSE_SUCCESS,
            { response: responseText }
          );
        }

        if (audioHelper) {
          const latestRecording = audioHelper.getLatestRecording();
          if (latestRecording?.filePath) {
            audioHelper.cleanupRecording(latestRecording.filePath);
          }
        }
      } catch (streamError) {
        console.error("Streaming error:", streamError);
        throw streamError;
      }

      return { success: true, data: responseText };
    } catch (error: any) {
      const mainWindow = this.deps.getMainWindow();
      console.error("Response generation error:", {
        message: error.message,
        code: error.code,
        response: error.response?.data,
      });

      if (error.code === "ETIMEDOUT" || error.response?.status === 504) {
        this.isCurrentlyProcessing = false;
        this.deps.setHasFollowedUp(false);
        this.deps.clearQueues();
        this.deps.setView("initial");
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("reset-view");
          mainWindow.webContents.send(
            this.deps.PROCESSING_EVENTS.INITIAL_RESPONSE_ERROR,
            "Request timed out. The server took too long to respond. Please try again."
          );
        }
        return {
          success: false,
          error: "Request timed out. Please try again.",
        };
      }

      if (
        error.response?.data?.error?.includes(
          "Please close this window and re-enter a valid Open AI API key."
        ) ||
        error.response?.data?.error?.includes("API key not found")
      ) {
        if (mainWindow) {
          mainWindow.webContents.send(
            this.deps.PROCESSING_EVENTS.API_KEY_INVALID
          );
        }
        return { success: false, error: error.response.data.error };
      }

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(
          this.deps.PROCESSING_EVENTS.INITIAL_RESPONSE_ERROR,
          error.message ||
            "Server error during response generation. Please try again."
        );
      }
      this.deps.setView("initial");
      return {
        success: false,
        error: error.message || "Unknown error during response generation",
      };
    }
  }

  private async processExtraScreenshotsHelper(
    screenshots: Array<{ path: string; data: string }>
  ) {
    try {
      const imageDataList = screenshots.map((screenshot) => screenshot.data);
      const mainWindow = this.deps.getMainWindow();

      const provider = process.env.API_PROVIDER || "gemini";
      const apiKey = process.env.API_KEY;

      const model = await this.deps.getConfiguredModel();

      if (!apiKey) {
        throw new Error("API key not found. Please configure it in settings.");
      }

      console.log(
        `Processing follow-up screenshots with provider: ${provider}, model: ${model}`
      );

      const base64Images = imageDataList.map((data) => data);

      const genAI = new GoogleGenerativeAI(apiKey);
      const geminiModelId = model.startsWith("gemini-")
        ? `models/${model}`
        : model;

      // Get thinking level for Gemini 3
      const thinkingLevel = process.env.THINKING_LEVEL || "low";
      const isGemini3 = model.includes("gemini-3");

      const modelConfig: any = { model: geminiModelId };

      // Add thinking level only for Gemini 3 models
      if (isGemini3) {
        modelConfig.generationConfig = {
          thinkingConfig: {
            thinkingLevel: thinkingLevel,
          },
        };
      }

      const geminiModel = genAI.getGenerativeModel(modelConfig);

      const imageParts = base64Images.map((data) => ({
        inlineData: {
          mimeType: "image/png",
          data: data,
        },
      }));

      const contentParts = [...imageParts];
      console.log(
        `Follow-up images added to contentParts: ${imageParts.length}`
      );

      const audioHelper = this.deps.getAudioHelper();
      let hasAudioInstructions = false;

      if (audioHelper) {
        const recordingStatus = audioHelper.getRecordingStatus();
        if (recordingStatus.isRecording && recordingStatus.recording) {
          try {
            const audioFilePath =
              await audioHelper.saveCurrentRecordingForProcessing();
            if (audioFilePath) {
              const audioBase64 = await audioHelper.getAudioBase64(
                audioFilePath
              );
              if (audioBase64) {
                hasAudioInstructions = true;
                console.log(
                  `Follow-up audio data available - Base64 length: ${audioBase64.length} characters`
                );

                contentParts.push({
                  inlineData: {
                    mimeType: "audio/wav",
                    data: audioBase64,
                  },
                });

                console.log(
                  `Follow-up audio added to contentParts as multimodal input`
                );
                console.log(
                  `Follow-up total contentParts: ${contentParts.length} (${imageParts.length} images + 1 audio)`
                );
              } else {
                console.log(
                  `Follow-up audio file found but Base64 conversion failed`
                );
              }
            } else {
              console.log(`Follow-up no audio file path available`);
            }
          } catch (error) {
            console.error(
              "Follow-up error getting audio data for prompt:",
              error
            );
          }
        } else {
          console.log(`Follow-up no audio recording available`);
        }
      } else {
        console.log(`Follow-up audio helper not available`);
      }

      const promptLines = [];

      if (hasAudioInstructions) {
        const recordingStatus = audioHelper!.getRecordingStatus();
        const recordingModeText =
          recordingStatus.recording!.recordingMode === "mixed"
            ? "both system audio and microphone input"
            : recordingStatus.recording!.recordingMode === "microphone-only"
            ? "microphone input only"
            : "system audio only";

        promptLines.push(
          `You are a helpful assistant. This is a follow‑up. Use the new images and the audio to give a clear, simple answer.`,
          ``,
          `## Follow‑up Audio`,
          ``,
          `You have ${Math.round(
            (recordingStatus.recording!.duration || 0) / 1000
          )} seconds of audio (${recordingModeText}). Focus on the latest instructions and build on what came before.`,
          ``,
          `**Important rules:**`,
          `1. Focus on the most recent audio first.`,
          `2. If something is unclear, use the images and prior context to infer it.`,
          `3. Do the task; avoid long descriptions.`,
          `4. Keep it short, direct, and easy to follow.`,
          `5. Show how this continues or improves the previous result.`,
          `6. If the topic is a concept or algorithm, explain it simply and completely.`,
          ``,
          `**When the follow‑up is about a concept or algorithm, include:**`,
          `- A short, clear definition`,
          `- How it works (main idea)`,
          `- Simple examples`,
          `- Real‑world uses`,
          `- Performance: time and space complexity`,
          `- Edge cases and trade‑offs`,
          `- Related ideas and patterns`,
          `- Best practices`,
          `- Common interview follow‑ups`,
          ``,
          `If multiple requests are in the audio, handle the newest ones first.`,
          ``
        );
      } else {
        promptLines.push(
          `You are a helpful assistant. This is a follow‑up. Use the new images to add helpful, simple guidance.`,
          ``,
          `## Follow‑up Visual Task`,
          ``,
          `No audio was provided. Build on the previous step and add more value based on what you see.`,
          ``,
          `**Approach:**`,
          `1. Continue from the last result and improve it.`,
          `2. Suggest the next best steps or fixes.`,
          `3. Keep help practical and step‑by‑step.`,
          `4. If this is a learning topic, explain it simply and fully.`,
          ``,
          `**When the follow‑up is about a concept or algorithm, include:**`,
          `- A short, clear definition`,
          `- How it works (main idea)`,
          `- Simple examples`,
          `- Real‑world uses`,
          `- Performance: time and space complexity`,
          `- Edge cases and trade‑offs`,
          `- Related ideas and patterns`,
          `- Best practices`,
          `- Common interview follow‑ups`,
          ``
        );
      }

      promptLines.push(
        `---`,
        `Use this same structure for the follow‑up (Markdown):`,
        ``,
        `# Follow‑up Analysis`,
        hasAudioInstructions
          ? `**Context:** In one or two lines, say what changed based on the new audio and images, and how it continues from before.`
          : `**Context:** In one or two lines, say what changed in the new images, and how you will build on the previous step.`,
        ``,
        `# Advanced Solution`,
        `**For Educational/Concept Follow‑ups:**`,
        `- **Build on Context:** Expand the earlier explanation`,
        `- **Details:** Add the next level of detail`,
        `- **Examples:** Show clearer or stronger examples`,
        `- **Real‑World:** Note practical uses`,
        `- **Performance:** Time/space complexity, limits, alternatives`,
        `- **Best Practices:** What to prefer and avoid`,
        `- **Interview Notes:** Useful follow‑ups`,
        ``,
        `**For Implementation Follow‑ups:**`,
        hasAudioInstructions
          ? `Do the follow‑up steps from the audio. If something is unclear, state your assumption and proceed.`
          : `Do the follow‑up steps from the images. Keep it short and practical.`,
        ``,
        `**Show progress:**`,
        `- Mention edge cases and pitfalls`,
        `- Note scalability/maintainability when relevant`,
        `- Mention tests or debugging steps if useful`,
        `- Refer to known patterns when helpful`,
        ``,
        `# Enhanced Implementation`,
        `Provide TWO code blocks:`,
        `- **Brute Force Version:** The earlier or naive approach (clearly labeled)`,
        `- **Optimized Version:** The improved follow‑up approach (clearly labeled)`,
        `- Use \`\`\`language\ncode\n\`\`\` for each block`,
        ``,
        `## Change Log (Brute ➝ Optimized)`,
        `- **What Changed:** List the key differences`,
        `- **Why It Changed:** Explain the reason (performance, memory, clarity)`,
        `- **Impact:** Note time/space complexity improvement and trade‑offs`,
        ``,
        `# Progressive Insights`,
        hasAudioInstructions
          ? `**If Educational:** List the main new ideas, including performance and edge cases. **If Implementation:** Summarize the follow‑up change and benefit.`
          : `**If Educational:** List the main new ideas, including performance and edge cases. **If Implementation:** Summarize the follow‑up change and benefit.`,
        ``,
        `---`,
        hasAudioInstructions
          ? `Reminder: Prefer recent audio, be clear about assumptions, keep it concise.`
          : `Reminder: Be proactive, helpful, and concise.`,
        `CODE FORMATTING: Use ONLY \`\`\` WITH the language specifier for all code blocks.`
      );
      const prompt = promptLines.join("\n");

      let followUpResponse = "";

      try {
        const result = await geminiModel.generateContentStream([
          prompt,
          ...contentParts,
        ]);

        let accumulatedText = "";
        for await (const chunk of result.stream) {
          const chunkText = chunk.text();
          accumulatedText += chunkText;

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send(
              this.deps.PROCESSING_EVENTS.FOLLOW_UP_CHUNK,
              { response: accumulatedText }
            );
          }
        }

        followUpResponse = accumulatedText;

        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(
            this.deps.PROCESSING_EVENTS.FOLLOW_UP_SUCCESS,
            { response: followUpResponse }
          );
        }

        if (audioHelper) {
          const latestRecording = audioHelper.getLatestRecording();
          if (latestRecording?.filePath) {
            audioHelper.cleanupRecording(latestRecording.filePath);
          }
        }

        return { success: true, data: followUpResponse };
      } catch (error: any) {
        console.error("Follow-up processing error details:", {
          message: error.message,
          code: error.code,
          response: error.response?.data,
        });

        if (
          error.message === "Request aborted" ||
          error.name === "AbortError" ||
          error.name === "GoogleGenerativeAIAbortError" ||
          error.message?.includes("Request aborted")
        ) {
          return { success: false, error: "Follow-up processing canceled." };
        }

        if (error.code === "ETIMEDOUT" || error.response?.status === 504) {
          this.isCurrentlyProcessing = false;
          this.deps.setHasFollowedUp(false);
          this.deps.clearQueues();
          return {
            success: false,
            error: "Request timed out. Please try again.",
          };
        }

        return {
          success: false,
          error: error.message || "Unknown error during follow-up processing",
        };
      }
    } catch (error: any) {
      console.error("Follow-up processing error:", error);

      this.isCurrentlyProcessing = false;
      this.deps.setHasFollowedUp(false);

      const mainWindow = this.deps.getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(
          this.deps.PROCESSING_EVENTS.FOLLOW_UP_ERROR,
          error.message || "Unknown error during follow-up processing"
        );
      }

      return {
        success: false,
        error: error.message || "Unknown error during follow-up processing",
      };
    }
  }

  public resetProcessing(): void {
    this.isCurrentlyProcessing = false;
    this.deps.setHasFollowedUp(false);
    this.deps.clearQueues();
    this.deps.setView("initial");

    const mainWindow = this.deps.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("reset-view");
    }
  }

  public isProcessing(): boolean {
    return this.isCurrentlyProcessing;
  }
}
