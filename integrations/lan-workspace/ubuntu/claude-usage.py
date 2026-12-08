"""Read Claude Code's statusLine events inside the signed-in user's VM."""
import contextlib
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import shlex
import sys
import tempfile
import time


def atomic_write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(data)
            tmp.flush()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def receipt():
    # A callback from a still-running session with an old token cannot update
    # the new account's numbers. Only a digest is used in a private filename.
    token = os.environ.get("CLAUDE_CODE_OAUTH_TOKEN")
    if not token:
        return None
    base = Path.home() / ".cache/duodian-terminal/usage"
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    return base / hashlib.sha256(token.encode()).hexdigest()


def capture(event):
    windows = {}
    for field, key in (("seven_day", "week"), ("five_hour", "fiveHour")):
        item = (event.get("rate_limits") or {}).get(field)
        if not isinstance(item, dict):
            continue
        value, reset = item.get("used_percentage"), item.get("resets_at")
        if type(value) in (float, int) and math.isfinite(value) and 0 <= value <= 100:
            windows[key] = {"percent": value, "resetsAt": reset if type(reset) in (int, float) and math.isfinite(reset) else None}
    path = receipt()
    if not windows or not path:
        return
    now = int(time.time())
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        previous = json.loads(path.read_bytes()) if path.exists() else {}
        for key, old in previous.get("windows", {}).items():
            reset = old.get("resetsAt")
            if reset and reset > now:
                new = windows.get(key)
                if not new or (new["resetsAt"] == reset and new["percent"] < old["percent"]):
                    windows[key] = old
        if previous.get("windows") != windows or now - previous.get("observed", 0) >= 60:
            atomic_write(path, json.dumps({"windows": windows, "observed": now}).encode())


def install():
    # Run as the guest login user. Preserve an existing custom status line by
    # teeing its exact input into the original command, in the original shell.
    settings = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude") / "settings.json"
    settings.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if settings.is_symlink():
        return
    before = settings.read_bytes() if settings.exists() else None
    config = json.loads(before) if before is not None else {}
    line = config.get("statusLine", {})
    if not isinstance(line, dict) or line.get("type", "command") != "command":
        return
    command = line.get("command", "")
    collector = "/usr/bin/python3 " + shlex.quote(str(Path(__file__).resolve())) + " capture"
    if not isinstance(command, str) or command == collector or command.startswith(collector + " --forward |"):
        return
    if command:
        collector += " --forward | (\n" + command + "\n)"
    config["statusLine"] = {**line, "type": "command", "command": collector}
    if (settings.read_bytes() if settings.exists() else None) == before:
        atomic_write(settings, (json.dumps(config, ensure_ascii=False, indent=2) + "\n").encode())


if __name__ == "__main__":
    action = sys.argv[1]
    if action == "capture":
        data = sys.stdin.buffer.read()
        if "--forward" in sys.argv:
            with contextlib.suppress(BrokenPipeError):
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
        with contextlib.suppress(OSError, ValueError, TypeError, AttributeError):
            capture(json.loads(data))
    elif action == "install":
        install()
    elif action == "read":
        path = receipt()
        print(path.read_text() if path and path.is_file() else "null")
