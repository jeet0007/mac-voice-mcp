// The shared files' shapes: what the server, the hook and Voice Buddy accept from disk.
import assert from "node:assert/strict";
import test from "node:test";
import { errorMessage, parseCall, parseCallArgs, parseEntry, parseMark, parsePhase, parseSpeakArgs, toError } from "../hooks/voice-shapes.mjs";

test("a mailbox entry is its text and time, nothing else", () => {
  assert.deepEqual(parseEntry({ text: "use main", at: 1700000000000 }), { text: "use main", at: 1700000000000 });
  assert.deepEqual(parseEntry({ text: "", at: 5 }), { text: "", at: 5 }, "only the name: they want to talk");
  assert.deepEqual(parseEntry({ text: "hi", at: 5, extra: "dropped", __proto__: { x: 1 } }), { text: "hi", at: 5 });
  for (const bad of [null, undefined, "use main", 42, [], {}, { text: "hi" }, { at: 5 }, { text: 7, at: 5 }, { text: "hi", at: "5" }, { text: "hi", at: Infinity }, { text: "hi", at: NaN }]) {
    assert.equal(parseEntry(bad), null, JSON.stringify(bad));
  }
});

test("call.json is whose call it is, when it started, and where it is moving; any of it can be missing", () => {
  assert.deepEqual(parseCall({ pid: 1, session: "s1", startedAt: 1000, duplex: "full" }), { pid: 1, session: "s1", startedAt: 1000, movingTo: null });
  assert.deepEqual(parseCall({ pid: 1, startedAt: 1000 }), { pid: 1, session: null, startedAt: 1000, movingTo: null }, "no window named yet");
  assert.deepEqual(parseCall({ pid: 1, startedAt: 1000, movingTo: 2 }), { pid: 1, session: null, startedAt: 1000, movingTo: 2 }, "another window asked for it");
  assert.deepEqual(parseCall({ pid: 1.5, session: "", startedAt: "1000", movingTo: "2" }), { pid: null, session: null, startedAt: null, movingTo: null }, "wrong types count as missing");
  assert.deepEqual(parseCall({}), { pid: null, session: null, startedAt: null, movingTo: null });
  for (const bad of [null, undefined, "call", 3, []]) assert.equal(parseCall(bad), null, JSON.stringify(bad));
});

test("listening.state and stop are a time, and the window when they name one", () => {
  assert.deepEqual(parseMark({ at: 5, session: "s1" }), { at: 5, session: "s1" });
  assert.deepEqual(parseMark({ at: 5 }), { at: 5, session: null }, "a stop for every window");
  assert.deepEqual(parseMark({ at: 5, session: 7 }), { at: 5, session: null });
  for (const bad of [null, "x", [], {}, { session: "s1" }, { at: "5" }]) assert.equal(parseMark(bad), null, JSON.stringify(bad));
});

test("phase.json is its phase", () => {
  assert.equal(parsePhase({ phase: "listening", at: 5 }), "listening");
  for (const bad of [null, {}, { phase: "" }, { phase: 1 }, ["listening"]]) assert.equal(parsePhase(bad), null, JSON.stringify(bad));
});

test("voice-mcp's tool inputs: only listen: false turns the mic off, and a call starts or ends", () => {
  assert.deepEqual(parseSpeakArgs({ text_to_speak: "hi", listen: false }), { listen: false });
  for (const on of [{ listen: true }, { listen: "false" }, {}, null]) assert.deepEqual(parseSpeakArgs(on), { listen: true }, JSON.stringify(on));
  assert.deepEqual(parseCallArgs({ action: "start" }), { action: "start" });
  assert.deepEqual(parseCallArgs({ action: "end" }), { action: "end" });
  for (const none of [{ action: "pause" }, {}, null]) assert.deepEqual(parseCallArgs(none), { action: null }, JSON.stringify(none));
});

test("a caught error becomes its message, or an Error", () => {
  const e = new TypeError("boom");
  assert.equal(errorMessage(e), "boom");
  assert.equal(errorMessage("plain"), "plain");
  assert.equal(toError(e), e, "an Error stays itself");
  assert.equal(toError(42).message, "42");
});
