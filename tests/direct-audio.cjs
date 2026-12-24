const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: flush } = require("node:timers/promises");
require.cache[require.resolve("electron")] = { exports: {} };
const {
  StandardAudioSession,
  DIRECT_AUDIO_MODE_ID,
} = require("../dist-electron/StandardAudioSession");
const { GeminiLiveHelper } = require("../dist-electron/GeminiLiveHelper");

function makeDeps(overrides = {}) {
  const events = { starts: 0, chunks: [], completes: [], errors: [], usage: [], logs: [] };
  const deps = {
    getApiKey: async () => "test-key",
    getLiveModel: async () => DIRECT_AUDIO_MODE_ID,
    getThinkingLevel: async () => "minimal",
    getLiveAudioMode: async () => "system",
    getScreenshotHelper: () => null,
    onStatusChange() {},
    onTurnStart() { events.starts++; },
    onTextChunk(t) { events.chunks.push(t); },
    onTurnComplete(t) { events.completes.push(t); },
    onError(e) { events.errors.push(e); },
    onUsage(u) { events.usage.push(u); },
    log(m) { events.logs.push(m); },
    ...overrides,
  };
  return { deps, events };
}

function pcmFrame(tagByte) {
  const b = Buffer.alloc(3200);
  b.fill(tagByte);
  return b;
}

function sseResponse(text, usage) {
  const payload = {
    candidates: [{ index: 0, content: { role: "model", parts: [{ text }] } }],
    ...(usage ? { usageMetadata: usage } : {}),
  };
  return new Response(`data: ${JSON.stringify(payload)}\n\n`);
}

test("reorders out-of-order frames, drops duplicates, preserves pre-roll, and sends single WAV to gemini-3.8-flash", async (t) => {
  const { deps, events } = makeDeps();
  const requests = [];
  t.mock.method(global, "fetch", async (url, opts) => {
    requests.push({ url, body: JSON.parse(opts.body) });
    return sseResponse("First answer", { promptTokenCount: 320, candidatesTokenCount: 80, totalTokenCount: 400 });
  });

  const session = new StandardAudioSession(deps, "test-key", () => "System prompt", {
    pauseFrames: 6,
    preRollFrames: 2,
    minVoicedFrames: 2,
    silenceThreshold: 0.02,
    thinking: "minimal",
  });

  // 2 pre-roll silence frames (below 0.02 threshold)
  session.acceptOrderedFrame({ seq: 1, timestampMs: 100, data: pcmFrame(1), rms: 0.005 });
  session.acceptOrderedFrame({ seq: 2, timestampMs: 200, data: pcmFrame(2), rms: 0.005 });
  // Duplicate seq=2 must be ignored
  session.acceptOrderedFrame({ seq: 2, timestampMs: 205, data: pcmFrame(99), rms: 0.9 });
  // Out-of-order voice frames: seq 4 arrives before seq 3
  session.acceptOrderedFrame({ seq: 4, timestampMs: 400, data: pcmFrame(4), rms: 0.05 });
  session.acceptOrderedFrame({ seq: 3, timestampMs: 300, data: pcmFrame(3), rms: 0.05 });
  session.acceptOrderedFrame({ seq: 5, timestampMs: 500, data: pcmFrame(5), rms: 0.05 });
  // 6 quiet frames finish utterance
  for (let i = 0; i < 6; i++) {
    session.acceptOrderedFrame({ seq: 6 + i, timestampMs: 600 + i * 100, data: pcmFrame(6 + i), rms: 0.001 });
  }

  await new Promise((r) => setTimeout(r, 40));
  await flush();

  const metrics = session.getMetrics();
  assert.equal(metrics.framesDuplicate, 1);
  assert.equal(metrics.framesReordered, 1);
  assert.equal(metrics.utterancesSent, 1);

  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /gemini-3\.8-flash:streamGenerateContent/);
  assert.deepEqual(requests[0].body.generationConfig.responseModalities, ["TEXT"]);
  // MINIMAL must clamp to LOW for gemini-3.8-flash
  assert.equal(requests[0].body.generationConfig.thinkingConfig.thinkingLevel, "LOW");

  // Verify WAV bytes preserve strict order: pre-roll 1,2 + voice 3,4,5 + 2 tail frames 6,7 (no dup 99!)
  const wavPart = requests[0].body.contents[0].parts.find((p) => p.inlineData?.mimeType === "audio/wav");
  assert.ok(wavPart, "Expected inline audio/wav part");
  const wavBuf = Buffer.from(wavPart.inlineData.data, "base64");
  assert.equal(wavBuf.toString("ascii", 0, 4), "RIFF");
  const pcm = wavBuf.subarray(44);
  assert.equal(pcm.length, 7 * 3200);
  for (let i = 0; i < 7; i++) {
    assert.equal(pcm[i * 3200], i + 1, `Frame ${i} out of order`);
  }

  assert.deepEqual(events.completes, ["First answer"]);
  assert.equal(events.usage.length, 1);
  assert.equal(events.usage[0].source, "direct-audio");
  assert.equal(events.usage[0].model, "gemini-3.8-flash");
  session.stop(true);
});

test("maintains conversation context and retries transient network errors without stopping listener", async (t) => {
  const { deps, events } = makeDeps();
  const requests = [];
  let attempt = 0;
  t.mock.method(global, "fetch", async (url, opts) => {
    attempt++;
    requests.push(JSON.parse(opts.body));
    if (attempt === 2) {
      throw new Error("fetch failed: ECONNRESET");
    }
    const reply = attempt === 1 ? "Answer 1" : "Answer 2";
    return sseResponse(reply, { promptTokenCount: 100, candidatesTokenCount: 40, totalTokenCount: 140 });
  });

  const session = new StandardAudioSession(deps, "test-key", () => "System prompt", {
    maxRetries: 1,
    pauseFrames: 6,
    minVoicedFrames: 2,
    silenceThreshold: 0.01,
  });

  // Turn 1
  session.enqueue({ question: "What is Redis?" });
  await new Promise((r) => setTimeout(r, 40));
  // Turn 2: fails once with ECONNRESET, retries and succeeds with Turn 1 in context
  session.enqueue({ question: "Give an example." });
  await new Promise((r) => setTimeout(r, 650));
  await flush();

  assert.equal(events.errors.length, 0);
  assert.deepEqual(events.completes, ["Answer 1", "Answer 2"]);
  assert.equal(session.getMetrics().retriesAttempted, 1);
  const turn2Text = requests[2].contents[0].parts.map((p) => p.text || "").join("\n");
  assert.match(turn2Text, /Answer 1/);
  session.stop(true);
});

test("GeminiLiveHelper routes gemini-3.8-flash-direct without opening WebSocket", async () => {
  const { deps } = makeDeps();
  const live = new GeminiLiveHelper(deps);
  live.startAudioStream = async () => ({ success: true });
  const res = await live.startLiveSession();
  assert.equal(res.success, true);
  assert.equal(live.getStatus().model, DIRECT_AUDIO_MODE_ID);
  assert.equal(live.getStatus().responseMode, "TEXT");
  await live.stopLiveSession();
});
