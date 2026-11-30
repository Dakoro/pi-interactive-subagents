#!/usr/bin/env bash
# Stop hook for pi-spawned Claude sessions.
# Writes a sentinel file when Claude completes autonomously (no user interjection).

set -euo pipefail

# Guard: only act for pi-spawned sessions
if [ -z "${PI_CLAUDE_SENTINEL:-}" ]; then
  exit 0
fi

python3 - "$PI_CLAUDE_SENTINEL" <<'PYEOF'
import json
import os
import sys

sentinel = sys.argv[1]
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)

if data.get("stop_hook_active") is True:
    sys.exit(0)

transcript_path = data.get("transcript_path") or ""
if not transcript_path or not os.path.isfile(transcript_path):
    sys.exit(0)

def atomic_write(path: str, content: str) -> None:
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(content)
    os.replace(tmp, path)

try:
    atomic_write(f"{sentinel}.transcript", f"{transcript_path}\n")
except OSError:
    pass

count = 0
try:
    with open(transcript_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
                if entry.get("type") == "user" and isinstance(entry.get("message", {}).get("content"), str):
                    count += 1
            except (json.JSONDecodeError, AttributeError):
                pass
except OSError:
    sys.exit(0)

if count == 1:
    msg = data.get("last_assistant_message")
    text = msg if isinstance(msg, str) else ""
    try:
        atomic_write(sentinel, f"{text}\n" if text else "")
    except OSError:
        pass
PYEOF

exit 0
