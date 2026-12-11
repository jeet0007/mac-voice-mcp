// The shared files' shapes: what the server, the hook and Voice Buddy accept from disk.
import assert from "node:assert/strict";
import test from "node:test";
import { parseCall, parseEntry } from "../hooks/voice-shapes.mjs";

test("a mailbox entry is its text and time, nothing else", () => {
  assert.deepEqual(parseEntry({ text: "use main", at: 1700000000000 }), { text: "use main", at: 1700000000000 });
  assert.deepEqual(parseEntry({ text: "", at: 5 }), { text: "", at: 5 }, "only the name: they want to talk");
  assert.deepEqual(parseEntry({ text: "hi", at: 5, extra: "dropped", __proto__: { x: 1 } }), { text: "hi", at: 5 });
  for (const bad of [null, undefined, "use main", 42, [], {}, { text: "hi" }, { at: 5 }, { text: 7, at: 5 }, { text: "hi", at: "5" }, { text: "hi", at: Infinity }, { text: "hi", at: NaN }]) {
    assert.equal(parseEntry(bad), null, JSON.stringify(bad));
  }
});

test("call.json is whose call it is and when it started; either can be missing", () => {
  assert.deepEqual(parseCall({ pid: 1, session: "s1", startedAt: 1000, duplex: "full" }), { session: "s1", startedAt: 1000 });
  assert.deepEqual(parseCall({ pid: 1, startedAt: 1000 }), { session: null, startedAt: 1000 }, "no window named yet");
  assert.deepEqual(parseCall({ session: "", startedAt: "1000" }), { session: null, startedAt: null }, "wrong types count as missing");
  assert.deepEqual(parseCall({}), { session: null, startedAt: null });
  for (const bad of [null, undefined, "call", 3, []]) assert.equal(parseCall(bad), null, JSON.stringify(bad));
});
