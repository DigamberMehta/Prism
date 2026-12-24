const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setImmediate: flush } = require("node:timers/promises");
const sockets = [];
class Socket extends EventEmitter {
  static OPEN = 1;
  readyState = 1;
  sent = [];
  constructor() {
    super();
    sockets.push(this);
    queueMicrotask(() => this.emit("open"));
  }
  send(raw) {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    if (msg.setup) this.receive({setupComplete:{}});
  }
  receive(data) { this.emit("message", Buffer.from(JSON.stringify(data))); }
  close() { this.emit("close", 1000, Buffer.alloc(0)); }
}
require.cache[require.resolve("ws")] = { exports:Socket };
require.cache[require.resolve("electron")] = { exports:{} };
const {GeminiLiveHelper} = require("../dist-electron/GeminiLiveHelper");
const {listeningModel, TRANSCRIBE} = require("../dist-electron/StreamingSession");

async function start(model) {
  const replies = [], input = [];
  const live = new GeminiLiveHelper({
    getLiveModel: async () => model,
    getAnswerModel: async () => "gemini-3.6-flash",
    getApiKey: async () => "dummy",
    getLiveAudioMode: async () => "system",
    getThinkingLevel: async () => "low",
    onStatusChange(){}, log(){}, onTurnStart(){}, onTextChunk(){},
    onError: assert.fail, onTurnComplete: t=>replies.push(t), onInputTranscript:t=>input.push(t)
  });
  live.startAudioStream = async () => ({success:true});
  assert.equal((await live.startLiveSession()).success,true);
  return {live,ws:sockets.at(-1),input,replies};
}

test("previously stored audio choices require explicit opt-in", async () => {
  assert.equal(listeningModel(undefined,"gemini-4-live"),"gemini-3.5-flash-lite");
  assert.equal(listeningModel("gemini-live-1"),"gemini-live-1");
  const before=sockets.length;
  const {live}=await start("gemini-3.5-flash-lite");
  assert.equal(sockets.length,before);
  await live.stopLiveSession();
});

for (const model of ["gemini-4-live","gemini-live-1","gemini-3.8-live"]) {
  test(model+" uses native audio with interruption protection and silent transcript UI", async () => {
    const {live,ws,replies}=await start(model);
    const {setup}=ws.sent[0];
    assert.equal(setup.model,"models/"+model);
    assert.equal(setup.realtimeInputConfig.activityHandling,"NO_INTERRUPTION");
    assert.deepEqual(setup.generationConfig.responseModalities,["AUDIO"]);
    assert.deepEqual(setup.outputAudioTranscription,{});
    ws.receive({serverContent:{outputTranscription:{text:"First "}}});
    ws.receive({serverContent:{inputTranscription:{text:"Hmm."}}});
    ws.receive({serverContent:{outputTranscription:{text:"answer"},turnComplete:true}});
    assert.deepEqual(replies,["First answer"]);
    await live.stopLiveSession();
  });
}

test("Transcribe 1 streams PCM, coalesces chunks, and routes only final non-filler speech to selected text AI",async t=>{
  const {live,ws,replies,input}=await start(TRANSCRIBE);
  const calls=[];
  t.mock.method(global,"fetch",async (url,opts)=>{
    calls.push([url, JSON.parse(opts.body)]);
    return new Response('data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"answer"}]}}]}\n\n');
  });
  const {setup}=ws.sent[0];
  assert.equal(setup.model,"models/gemini-transcribe-live-1");
  assert.deepEqual(setup.generationConfig.responseModalities,["TEXT"]);
  assert.equal(setup.outputAudioTranscription,undefined);
  live.session.acceptFrame(Buffer.alloc(3200),0.1);
  // Brief 0.6s pause must NOT prematurely end the utterance
  for(let i=0;i<6;i++)live.session.acceptFrame(Buffer.alloc(3200),0);
  assert.notEqual(ws.sent.at(-1).realtimeInput?.audioStreamEnd,true);
  // Full VAD pause (default calm = 18 frames / 1.8s) sends audioStreamEnd
  for(let i=0;i<12;i++)live.session.acceptFrame(Buffer.alloc(3200),0);
  assert.equal(ws.sent[1].realtimeInput.audio.mimeType,"audio/pcm;rate=16000");
  assert.equal(ws.sent.at(-1).realtimeInput.audioStreamEnd,true);
  ws.receive({serverContent:{interimInputTranscription:{text:"partial"}}});
  ws.receive({serverContent:{inputTranscription:{text:"Okay."}}});
  ws.receive({serverContent:{inputTranscription:{text:"What is a closure?"}}});
  ws.receive({serverContent:{inputTranscription:{text:"Give an example."}}});
  // Wait for post-audioStreamEnd coalesce flush (350ms)
  await new Promise(r=>setTimeout(r,450));
  await flush();
  assert.equal(input.at(-1),"What is a closure? Give an example.");
  assert.deepEqual(replies,["answer"]);
  assert.equal(calls.length,1);
  assert.match(calls[0][0],/gemini-3.6-flash/);
  assert.deepEqual(calls[0][1].generationConfig.responseModalities,["TEXT"]);
  await live.stopLiveSession();
});

test("Transcribe 1 enters standby on idle 1008 abort and auto-reconnects when speech resumes",async()=>{
  const before = sockets.length;
  const {live,ws}=await start(TRANSCRIBE);
  assert.equal(sockets.length, before + 1);
  // Simulate Gemini closing idle socket after 60s silence
  ws.emit("close", 1008, Buffer.from("The operation was aborted."));
  assert.equal(live.getStatus().isLiveAudioActive, true);
  assert.equal(live.getStatus().isConnected, false);
  // Ensure it does NOT reconnect in a loop during silence
  await new Promise(r=>setTimeout(r,150));
  assert.equal(sockets.length, before + 1);
  // Speech resumes -> wakes up and opens a new socket automatically
  live.session.acceptFrame(Buffer.alloc(3200),0.1);
  await flush();
  assert.equal(sockets.length, before + 2);
  await live.stopLiveSession();
});
