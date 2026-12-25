// Run after compiling with tsc -p tsconfig.electron.json.
// Use the installed Gemini SDK with simulated HTTP responses. No API calls.
const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: flush } = require("node:timers/promises");
const main = require.resolve("../dist-electron/main");
require.cache[main] = { exports: { logToFile() {}, recordUsage() {} } };
const { ProcessingHelper } = require("../dist-electron/ProcessingHelper");
process.env.API_KEY = "test-only";
const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

function fixture() {
  const events = [];
  const screen = {
    getScreenshotQueue: () => [],
    getExtraScreenshotQueue: () => [],
    clearExtraScreenshotQueue() {},
  };
  const win = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (...args) => events.push(args) },
  };
  const deps = {
    getMainWindow: () => win,
    getScreenshotHelper: () => screen,
    getAudioHelper: () => null,
    getConfiguredModel: async () => "gemini-test",
    getView: () => "initial",
    setView() {}, setHasFollowedUp() {}, clearQueues() {},
    PROCESSING_EVENTS: new Proxy({}, { get: (_, event) => event }),
  };
  const helper = new ProcessingHelper(deps);
  return { events, helper, deps, win };
}

function event(text) {
  return "data: " + JSON.stringify({candidates: [{index: 0, content: { role: "model", parts: [{text}] }}]}) + "\n\n";
}

test("missing and destroyed windows never hold a lock", async () => {
  const {helper, deps, win} = fixture();
  for (const window of [null, {isDestroyed: () => true}]) {
    deps.getMainWindow = () => window;
    await helper.processScreenshots();
    await helper.processAudioOnly();
    assert.equal(helper.isProcessing(), false);
  }
  deps.getMainWindow = () => win;
  win.webContents.send = () => { throw new Error("window destroyed"); };
  await assert.rejects(helper.processScreenshots(), /window destroyed/);
  assert.equal(helper.isProcessing(), false);
});

test("reset aborts a stream and a late chunk cannot affect the replacement", async () => {
  const {helper, events} = fixture();
  const streams = [];
  global.fetch = async (_, {signal}) => new Response(new ReadableStream({
    start(controller) { streams.push({controller,signal}); }
  }));
  const first = helper.askFollowUpText("old");
  await flush();
  assert.equal((await helper.askFollowUpText("duplicate")).success, false);
  helper.resetProcessing();
  const second = helper.askFollowUpText("fresh");
  assert.equal((await first).success, false);
  await flush();
  assert.equal(streams[0].signal.aborted, true);
  streams[0].controller.enqueue(Buffer.from(event("stale")));
  streams[0].controller.close();
  await flush();
  assert.equal(helper.isProcessing(), true);
  streams[1].controller.enqueue(Buffer.from(event("answer")));
  streams[1].controller.close();
  assert.equal((await second).success, true);
  assert.deepEqual(helper.conversationHistory.map(t => t.text), ["fresh", "answer"]);
  assert.equal(events.filter(([name]) => name === "RESPONSE_SUCCESS").length, 1);
  assert.doesNotMatch(JSON.stringify(events), /stale|ERROR/);
});

test("late summary cannot overwrite new history after reset", async () => {
  const {helper} = fixture();
  let complete, signal;
  global.fetch = (_, opts) => {
    signal = opts.signal;
    return new Promise(resolve => { complete = resolve; });
  };
  for (let i=0; i<6; i++) helper.pushHistory(i%2 ? "model":"user", "a".repeat(21000));
  await flush();
  helper.resetProcessing();
  assert.equal(signal.aborted, true);
  helper.pushHistory("user", "fresh");
  complete(Response.json({candidates:[{content:{parts:[{text:"old summary"}]}}]}));
  await flush();
  assert.equal(helper.conversationSummary, "");
  assert.deepEqual(helper.conversationHistory.map(t => t.text), ["fresh"]);
});

test("60s timeout releases stalled requests and allows another request", async t => {
  const {helper, events} = fixture();
  t.mock.timers.enable({apis:["setTimeout"]});
  let signal;
  global.fetch = (_, opts) => { signal = opts.signal; return new Promise(() => {}); };
  const pending = helper.askFollowUpText("timeout");
  await flush();
  t.mock.timers.tick(59999);
  assert.equal(helper.isProcessing(), true);
  t.mock.timers.tick(1);
  assert.match((await pending).error, /60 seconds/);
  assert.equal(signal.aborted, true);
  assert.equal(helper.isProcessing(), false);
  assert.equal(events.filter(([name]) => name === "INITIAL_RESPONSE_ERROR").length, 1);
  global.fetch = async () => new Response(event("ok"));
  assert.equal((await helper.askFollowUpText("retry")).success, true);
});

test("reset during file preparation prevents generation and late UI updates", async () => {
  const {helper, deps, events} = fixture();
  let finish, signal, calls = 0;
  deps.getFileReferenceHelper = () => ({
    getEnabledCount: () => 1,
    getEnabledFileParts: (_, s) => {
      signal = s;
      return new Promise(resolve => { finish = resolve; });
    }
  });
  global.fetch = async () => { calls++; return new Response(event("late")); };
  const pending = helper.askFollowUpText("old");
  await flush();
  helper.resetProcessing();
  assert.equal((await pending).success, false);
  assert.equal(signal.aborted, true);
  finish({parts:[],names:[]});
  await flush();
  assert.equal(calls, 0);
  assert.equal(events.at(-1)[0], "reset-view");
});

test("audio and both screenshot modes send exactly one completion each", async () => {
  const {helper, deps, events} = fixture();
  helper.screenshotHelper.getScreenshotQueue = () => [__filename];
  const recording = {duration: 1000, recordingMode:"system-only"};
  global.fetch = async (_, opts) => {
    assert.match(opts.body, /Respond in English only/);
    return new Response(event("answer"));
  };
  await helper.processScreenshots();
  deps.getView = () => "response";
  await helper.processScreenshots();
  deps.getAudioHelper = () => ({
    hasPendingAudio: () => true, getLatestRecording: () => recording,
    saveCurrentRecordingForProcessing: async () => "test.wav",
    getAudioBase64: async () => "YWJj", clearPendingAudio() {},
  });
  await helper.processAudioOnly();
  assert.deepEqual(events.map(([name]) => name).filter(name => /SUCCESS|ERROR/.test(name)),
    ["RESPONSE_SUCCESS","FOLLOW_UP_SUCCESS","RESPONSE_SUCCESS"]);
  assert.equal(helper.isProcessing(), false);
});

test("timeout after the first streamed token releases the lock and suppresses late output", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const {helper,events} = fixture();
  let stream;
  global.fetch = async () => new Response(new ReadableStream({
    start(controller) { stream = controller; controller.enqueue(Buffer.from(event("first"))); }
  }));
  const pending = helper.askFollowUpText("partial");
  await flush();
  assert.equal(events.at(-1)[0], "RESPONSE_CHUNK");
  t.mock.timers.tick(60000);
  assert.match((await pending).error, /timed out/);
  stream.enqueue(Buffer.from(event("late")));
  stream.close();
  await flush();
  assert.equal(events.at(-1)[0], "INITIAL_RESPONSE_ERROR");
  assert.equal(helper.isProcessing(), false);
  assert.equal(helper.conversationHistory.length, 0);
});

test("summary timeout retains history and permits another summary", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const {helper} = fixture();
  global.fetch = () => new Promise(() => {});
  for (let i=0;i<6;i++) helper.pushHistory(i%2 ? "model" : "user", "x".repeat(21000));
  await flush();
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(helper.activeSummary,null);
  assert.equal(helper.conversationHistory.length,6);
  global.fetch = async () => Response.json({candidates:[{content:{parts:[{text:"new summary"}]}}]});
  helper.summarizeOlderHistoryInBackground();
  await flush();
  assert.equal(helper.conversationSummary,"new summary");
  assert.equal(helper.conversationHistory.length,2);
});

test("recorded answers reach follow-ups and preferences stay in system instructions", async t => {
  const {helper, deps} = fixture();
  const old = { ...process.env };
  t.after(() => {
    for (const key of ["INTERVIEW_ROLE", "CODING_LANGUAGE"]) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  process.env.INTERVIEW_ROLE = "Data Engineer";
  process.env.CODING_LANGUAGE = "Rust";
  const recording = {};
  deps.getAudioHelper = () => ({
    hasPendingAudio: () => true, getLatestRecording: () => recording,
    saveCurrentRecordingForProcessing: async () => "test.wav",
    getAudioBase64: async () => "YWJj", clearPendingAudio() {},
  });
  const requests = [];
  global.fetch = async (_, opts) => {
    requests.push(JSON.parse(opts.body));
    return new Response(event("Use a hash map."));
  };
  await helper.processAudioOnly();
  await helper.askFollowUpText("What about duplicates?");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    const rules = request.systemInstruction.parts[0].text;
    assert.match(rules, /Data Engineer/);
    assert.match(rules, /default to Rust/);
    assert.doesNotMatch(rules, /Java|What about duplicates/);
    assert.deepEqual(request.generationConfig.responseModalities, ["TEXT"]);
  }
  const parts = requests[1].contents[0].parts;
  assert.match(parts[0].text, /Use a hash map/);
  assert.match(parts.at(-1).text, /What about duplicates\?$/);
});

test("native Live uses spoken guidance and keeps pinned documents labeled", () => {
  const {buildInterviewSystemPrompt} = require("../dist-electron/InterviewPrompt");
  const prompt = buildInterviewSystemPrompt({
    nativeAudio: true, codingLanguage: "Kotlin",
    pinnedDocs: [{kind:"jd", name:"Job", text:"Requires SQL"}],
  });
  assert.match(prompt, /spoken phrasing/);
  assert.match(prompt, /default to Kotlin/);
  assert.doesNotMatch(prompt, /Markdown|Java/);
  assert.match(prompt, /"kind":"jd".*Requires SQL/);
});

test("full DSA prompts cover both solutions and end with interviewer questions", () => {
  const {buildInterviewSystemPrompt} = require("../dist-electron/InterviewPrompt");
  for (const nativeAudio of [false, true]) {
    const prompt = buildInterviewSystemPrompt({nativeAudio, codingLanguage: "Python"});
    assert.match(prompt, /default to Python/);
    assert.match(prompt, /Brute force:.*working code.*dry run.*time and auxiliary space complexity/i);
    assert.match(prompt, /From brute force to optimal:.*bottleneck.*step by step/);
    assert.match(prompt, /Optimal solution:.*working code.*Dry run the same input.*time and auxiliary space complexity/);
    assert.match(prompt, /4\. End with "Common interviewer follow-ups"/);
    assert.doesNotMatch(prompt, /Show alternative solutions only on request/);
  }
});
