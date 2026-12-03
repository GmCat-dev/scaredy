"""Scaredy GmCat: counts of AI agent and script use (Claude, 2026-12-03).

Agents (and any script that isn't a browser on scaredy.gmcat.io) may use Direct only: never the encrypted relay or
Short links, which both pass through our server. To see whether agents use it and whether Direct works for them, this
keeps COUNTS ONLY, per UTC day: no IP addresses, no room ids, no file names or sizes, nothing about people in browsers.

  rooms / joins             agent-marked rooms made (agent sending) / agent-marked joins (agent receiving)
  script_rooms / _joins     the same, from scripts that didn't say who they are (no Origin header, no "agent" field)
  connected / failed        the agent's own report: the direct connection opened / never opened (one per agent
                            side, so agent-to-agent counts twice)
  files_sent / _received    files an agent reports as fully delivered / fully saved
  relay_refused             an agent or script asked for the relay or a Short link and was told "Direct only"
  clients                   "<name> <version>" the agent says it is (e.g. "scaredy-agent 0.1.0"), counted

Saved to SCAREDY_AGENT_STATS (default /var/lib/gmcat-scaredy/agent-stats.json; systemd StateDirectory) at most once a
minute and when the service stops. Days older than KEEP_DAYS are dropped. GmCat HQ reads the file over SSH.
"""
import atexit
import json
import os
import re
import threading
import time
from pathlib import Path

PATH = Path(os.environ.get("SCAREDY_AGENT_STATS", "/var/lib/gmcat-scaredy/agent-stats.json"))
KEEP_DAYS = 400
FLUSH_EVERY = float(os.environ.get("SCAREDY_AGENT_STATS_EVERY", "60"))   # tests set 0 (save on every count)
FIELDS = ("rooms", "joins", "script_rooms", "script_joins", "connected", "failed", "files_sent", "files_received", "relay_refused")
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+ -]{0,39}$")
MAX_CLIENTS_PER_DAY = 50

_lock = threading.Lock()
_data = {"days": {}}
_dirty = False
_last_flush = 0.0


def _day():
    return time.strftime("%Y-%m-%d", time.gmtime())


def load():
    global _data
    try:
        d = json.loads(PATH.read_text())
        if isinstance(d, dict) and isinstance(d.get("days"), dict):
            _data = d
    except (OSError, ValueError):
        pass


def client_label(agent):
    """The agent's own {name, version}, cleaned, or None."""
    if not isinstance(agent, dict):
        return None
    name, ver = str(agent.get("name") or "").strip(), str(agent.get("version") or "").strip()
    if not NAME_RE.match(name):
        return None
    return name + (" " + ver if ver and NAME_RE.match(ver) else "")


def count(field, client=None):
    global _dirty
    if field not in FIELDS:
        return
    with _lock:
        day = _data["days"].setdefault(_day(), {})
        day[field] = day.get(field, 0) + 1
        if client and field in ("rooms", "joins"):
            cl = day.setdefault("clients", {})
            if client in cl or len(cl) < MAX_CLIENTS_PER_DAY:
                cl[client] = cl.get(client, 0) + 1
        _dirty = True
    maybe_flush()


def snapshot():
    with _lock:
        return json.loads(json.dumps(_data))


def flush(force=False):
    global _dirty, _last_flush
    with _lock:
        if not _dirty and not force:
            return
        days = _data["days"]
        for k in sorted(days)[:-KEEP_DAYS] if len(days) > KEEP_DAYS else []:
            del days[k]
        body = json.dumps(_data, separators=(",", ":"), sort_keys=True)
        _dirty, _last_flush = False, time.time()
    try:
        PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = PATH.with_suffix(".tmp")
        tmp.write_text(body)
        os.replace(tmp, PATH)
    except OSError as exc:
        print("agent stats not saved: %s" % exc, flush=True)


def maybe_flush():
    if time.time() - _last_flush >= FLUSH_EVERY:
        flush()


def _loop():
    while True:
        time.sleep(max(5, FLUSH_EVERY))
        flush()


def start():
    load()
    threading.Thread(target=_loop, daemon=True).start()
    atexit.register(flush)
