#!/bin/sh
# Runs after every tool call (Claude Code plugin hook). Starting Node each time would cost ~40 ms,
# so first check, in the shell, whether the user said anything while Claude worked: almost always
# every mailbox is empty and this exits at once. Only then does voice-mode.mjs hand over this session's.
cache="${VOICE_MCP_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/mac-voice-mcp}"
for f in "$cache/voice-mode/sessions/"*/inbox/*.json; do
  [ -e "$f" ] && exec node "$(dirname "$0")/voice-mode.mjs"
  break
done
exit 0
