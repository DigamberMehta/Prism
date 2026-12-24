// Compile with tsc -p tsconfig.electron.json, then run node --test tests/*.cjs
const {test, afterEach} = require("node:test");
const assert = require("node:assert/strict");
const {setImmediate: flush} = require("node:timers/promises");
const {TextLiveSession, isFiller, textModel} = require("../dist-electron/TextLiveSession");
const original = global.fetch;
afterEach(() => { global.fetch = original; });

function fixture(id = "gemini-4-live") {
  const answers = [], errors = [], partial = [], requests = [], transcripts = [];
  const deps = {
    onError: e => errors.push(e), onTurnStart() {},
    onTextChunk: t => partial.push(t), onTurnComplete: t => answers.push(t),
    onInputTranscript: t => transcripts.push(t),
  };
  const session = new TextLiveSession(deps, "fake", id, () => "English only", 13, 1500, "low");
  const intercept = handler => {
    global.fetch = async (url, options) => {
      requests.push({url, body:JSON.parse(options.body), signal: options.signal});
      return handler(url,options);
    };
  };
  return {session,answers,errors,partial,requests,transcripts,intercept};
}

const message = text => ({candidates:[{index:0, content:{role:"model",parts:[{text}]}}]});
const chunk = t => Buffer.from("data: " + JSON.stringify(message(t)) + "\n\n");
function speak(session) {
  for (let i=0;i<5;i++) session.acceptFrame(Buffer.alloc(3200,1),0.2);
  for (let i=0;i<13;i++) session.acceptFrame(Buffer.alloc(3200),0);
}

test("standalone acknowledgments only", () => {
  for (const word of ["hmm", "Okay!", "Hmm, okay.", "uh-huh", "अच्छा", "हम्म", "mm-hmm", "हां जी"]) {
    assert.equal(isFiller(word),true,word);
  }
  for (const word of ["Why?", "Okay, explain it", "हम्म, कैसे?", "What about O(n)?"]) {
    assert.equal(isFiller(word),false,word);
  }
});

for (const id of ["gemini-4-live","models/gemini-live-1","gemini-3.8-live","gemini-2.5-flash-native-audio-preview-12-2025"]) {
  test(id+" is safe when passed to clip mode", async () => {
    const {session,intercept,requests,answers,errors} = fixture(id);
    intercept(url => url.includes("streamGenerateContent") ? new Response(chunk("answer")) : Response.json(message("Why?")));
    speak(session);
    await flush();
    assert.deepEqual(errors,[]);
    assert.deepEqual(answers,["answer"]);
    assert.equal(requests.length,2);
    for (const {url,body} of requests) {
      assert.match(url,/models\/gemini-3\.5-flash-lite:/);
      assert.deepEqual(body.generationConfig.responseModalities,["TEXT"]);
    }
    const data = requests[0].body.contents[0].parts[1].inlineData;
    assert.equal(data.mimeType,"audio/wav");
    assert.equal(Buffer.from(data.data,"base64").toString("ascii",0,4),"RIFF");
    assert.doesNotMatch(JSON.stringify(requests[1].body),/audio\/wav/);
  });
}

test("speech never interrupts streaming, fillers do not generate replies, real questions queue", async () => {
  const {session,intercept,requests,answers,partial,errors,transcripts} = fixture();
  const replies = ["Hmm.", "okay", "Okay, why?"];
  let stream;
  intercept(url => {
    if (!url.includes("streamGenerateContent")) return Response.json(message(replies.shift()));
    if (stream) return new Response(chunk("second"));
    return new Response(new ReadableStream({start(c){ stream=c; c.enqueue(chunk("first")); }}));
  });
  session.enqueue({question:"Explain this."});
  await flush();
  speak(session); speak(session); speak(session);
  await flush();
  assert.deepEqual(partial,["first"]);
  assert.equal(requests.length,1);
  assert.equal(requests[0].signal.aborted,false);
  stream.enqueue(chunk(" completed")); stream.close();
  await flush(); await flush();
  assert.deepEqual(errors,[]);
  assert.deepEqual(answers,["first completed","second"]);
  assert.deepEqual(transcripts,["Okay, why?"]);
  assert.equal(requests.length,5);
  assert.match(JSON.stringify(requests.at(-1).body),/first completed/);
});

test("reset cancels both active and queued work", async () => {
  const {session,requests,intercept,answers} = fixture();
  intercept(() => new Promise(()=>{}));
  speak(session);
  speak(session);
  await flush();
  session.reset();
  await flush();
  assert.equal(requests.length,1);
  assert.equal(requests[0].signal.aborted,true);
  assert.deepEqual(answers,[]);
});

test("text rejection cannot trigger audio fallback", async () => {
  const {session,requests,intercept,errors} = fixture("custom-model");
  intercept(() => Response.json({error:{message:"Unsupported TEXT"}},{status:400}));
  session.enqueue({question:"Why?"});
  await flush();
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].body.generationConfig.responseModalities,["TEXT"]);
  assert.equal(errors.length,1);
  assert.equal(textModel("custom-model"),"custom-model");
});
