// The mod's tool matchers against the tools the server registers, under the plugin's scopes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CALL, SPEAK } from "../hooks/voice-tools.mjs";
import { sourceTools } from "../scripts/local-test.mjs";

const manifest = JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8"));

test("SPEAK and CALL each match exactly one registered tool, under the plugin and dev-plugin scopes", () => {
  const [server] = Object.keys(manifest.mcpServers);
  for (const plugin of [manifest.name, `${manifest.name}-dev`]) {
    const scoped = (tool) => `mcp__plugin_${plugin}_${server}__${tool}`;
    assert.deepEqual(sourceTools().filter((t) => SPEAK.test(scoped(t))), ["speak_and_listen"], plugin);
    assert.deepEqual(sourceTools().filter((t) => CALL.test(scoped(t))), ["call"], plugin);
  }
  assert.equal(SPEAK.test("mcp__plugin_mac-voice-mcp_voice-mcp__speak_and_listen"), true);
  assert.equal(CALL.test("mcp__plugin_mac-voice-mcp-dev_voice-mcp__call"), true);
});
