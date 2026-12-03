#!/usr/bin/env python3
"""Tests for the Scaredy GmCat service (standard library only). Run: python3 test_server.py
Starts the service on a spare local port and checks what the page promises: rooms live in memory only, a relay piece
is handed over once and then forgotten, a short link hands its key to people who join, a refresh (close "soon", then
resume) keeps the link, and a stop closes it at once. Claude, 2026-11-20."""
import json
import os
import threading
import socket
import subprocess
import sys
import time
import unittest
import urllib.error
import urllib.request

import tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
STATS_FILE = os.path.join(tempfile.mkdtemp(prefix="scaredy-test-"), "agent-stats.json")
os.environ.update(SCAREDY_AGENT_STATS=STATS_FILE, SCAREDY_AGENT_STATS_EVERY="0")   # agent counts: a temp file, saved at once
SERVER = os.path.join(HERE, "server.py") if os.path.exists(os.path.join(HERE, "server.py")) else os.path.join(HERE, "..", "server", "server.py")


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


class Scaredy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.port = free_port(); cls.base = "http://127.0.0.1:%d" % cls.port
        env = dict(os.environ, SCAREDY_PORT=str(cls.port), SCAREDY_ORIGINS=cls.base, SCAREDY_CLEAN_EVERY="2")
        cls.proc = subprocess.Popen([sys.executable, SERVER], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(50):
            try:
                urllib.request.urlopen(cls.base + "/api/health", timeout=1); break
            except OSError:
                time.sleep(0.1)

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate(); cls.proc.wait(5)

    def call(self, method, path, body=None, raw=None, headers=None):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        h = {"Content-Type": "application/json", "Origin": self.base}; h.update(headers or {})
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                b = r.read(); ct = r.headers.get("Content-Type", "")
                return r.status, (json.loads(b) if "json" in ct and b else b)
        except urllib.error.HTTPError as e:
            b = e.read()
            try:
                return e.code, json.loads(b)
            except ValueError:
                return e.code, b

    def room(self, mode="direct", **extra):
        st, d = self.call("POST", "/api/rooms", dict(mode=mode, **extra)); self.assertEqual(st, 201); return d

    def test_signalling_between_two_pages(self):
        r = self.room()
        st, j = self.call("POST", "/api/%s/join" % r["room"], {}); self.assertEqual(st, 200)
        st, d = self.call("GET", "/api/%s/poll?token=%s" % (r["room"], r["token"]))
        self.assertEqual(d["msgs"][0], {"type": "join", "peer": j["peer"]})
        self.call("POST", "/api/%s/send" % r["room"], {"token": r["token"], "to": j["peer"], "data": {"type": "offer"}})
        st, d = self.call("GET", "/api/%s/poll?token=%s" % (r["room"], j["token"]))
        self.assertEqual(d["msgs"][0]["data"], {"type": "offer"})
        st, _ = self.call("POST", "/api/%s/send" % r["room"], {"token": "wrong", "to": "sender", "data": {}}); self.assertEqual(st, 403)

    def test_relay_piece_is_handed_over_once(self):
        r = self.room("relay"); _, j = self.call("POST", "/api/%s/join" % r["room"], {})
        path = "/api/%s/relay/%s/0" % (r["room"], j["peer"])
        st, _ = self.call("POST", path, raw=b"locked-bytes", headers={"X-Scaredy-Token": r["token"], "Content-Type": "application/octet-stream"})
        self.assertEqual(st, 200)
        st, body = self.call("GET", path + "?token=" + j["token"]); self.assertEqual((st, body), (200, b"locked-bytes"))
        # a read cut off by a dropped connection can ask again...
        st, body = self.call("GET", path + "?token=" + j["token"]); self.assertEqual((st, body), (200, b"locked-bytes"))
        # ...and asking for the next piece forgets it: piece 0 is gone for good (the next ask just waits, 204)
        stop = threading.Event()
        def sender_page():                                                         # the sender's page keeps checking in
            while not stop.is_set():
                try:
                    self.call("GET", "/api/%s/poll?token=%s" % (r["room"], r["token"]))
                except OSError:                                                    # the test server is shutting down
                    return
        threading.Thread(target=sender_page, daemon=True).start(); self.addCleanup(stop.set)
        nxt = "/api/%s/relay/%s/1" % (r["room"], j["peer"])
        t = time.time(); st, _ = self.call("GET", nxt + "?token=" + j["token"]); self.assertEqual(st, 204); self.assertGreater(time.time() - t, 15)
        st, _ = self.call("GET", path + "?token=" + j["token"]); self.assertEqual(st, 204)

    def test_short_link_hands_over_its_key(self):
        r = self.room("short", key="A" * 22); st, j = self.call("POST", "/api/%s/join" % r["room"], {})
        self.assertEqual((st, j["key"], j["mode"]), (200, "A" * 22, "short"))
        st, _ = self.call("POST", "/api/rooms", {"mode": "short", "key": "bad key!"}); self.assertEqual(st, 400)

    def test_refresh_keeps_the_link_and_stop_ends_it(self):
        r = self.room(); _, j = self.call("POST", "/api/%s/join" % r["room"], {})
        self.call("POST", "/api/%s/close" % r["room"], {"token": r["token"], "soon": True})        # page unloading
        st, d = self.call("POST", "/api/%s/resume" % r["room"], {"token": r["token"]}); self.assertEqual(st, 200)
        st, d = self.call("GET", "/api/%s/poll?token=%s" % (r["room"], j["token"]))
        self.assertEqual(d["msgs"][0]["data"]["type"], "again")                                   # receiver reconnects
        self.call("POST", "/api/%s/close" % r["room"], {"token": r["token"]})                      # Stop sharing
        st, d = self.call("POST", "/api/%s/join" % r["room"], {}); self.assertEqual((st, d.get("code")), (404, "gone"))

    def test_direct_falls_back_to_relay_for_one_person(self):
        r = self.room("direct", fallback=True)
        _, j = self.call("POST", "/api/%s/join" % r["room"], {}); self.assertTrue(j["fallback"])
        _, k = self.call("POST", "/api/%s/join" % r["room"], {})
        hdr = {"X-Scaredy-Token": r["token"], "Content-Type": "application/octet-stream"}
        path = "/api/%s/relay/%s/0" % (r["room"], j["peer"])
        st, _ = self.call("POST", path, raw=b"x", headers=hdr); self.assertEqual(st, 400)            # not switched yet
        st, _ = self.call("POST", "/api/%s/send" % r["room"], {"token": j["token"], "to": j["peer"], "data": {"type": "relay"}})
        self.assertEqual(st, 403)                                                                    # only the sender switches
        st, _ = self.call("POST", "/api/%s/send" % r["room"], {"token": r["token"], "to": j["peer"], "data": {"type": "relay"}})
        self.assertEqual(st, 200)
        st, d = self.call("GET", "/api/%s/poll?token=%s" % (r["room"], j["token"])); self.assertEqual(d["msgs"][0]["data"], {"type": "relay"})
        st, _ = self.call("POST", path, raw=b"locked", headers=hdr); self.assertEqual(st, 200)
        st, body = self.call("GET", path + "?token=" + j["token"]); self.assertEqual((st, body), (200, b"locked"))
        st, _ = self.call("POST", "/api/%s/relay/%s/0" % (r["room"], k["peer"]), raw=b"x", headers=hdr); self.assertEqual(st, 400)  # others stay direct
        # a refresh remembers who uses the relay
        self.call("POST", "/api/%s/close" % r["room"], {"token": r["token"], "soon": True})
        self.call("POST", "/api/%s/resume" % r["room"], {"token": r["token"]})
        st, d = self.call("GET", "/api/%s/poll?token=%s" % (r["room"], r["token"]))
        self.assertEqual({m["peer"]: m["via"] for m in d["msgs"]}, {j["peer"]: "relay", k["peer"]: ""})

    def test_leaving_and_stopping_are_cleaned_up_without_visitors(self):
        hdr = lambda tok: {"X-Scaredy-Token": tok, "Content-Type": "application/octet-stream"}
        r = self.room("relay"); _, j = self.call("POST", "/api/%s/join" % r["room"], {})
        self.call("POST", "/api/%s/relay/%s/0" % (r["room"], j["peer"]), raw=b"x" * 1000, headers=hdr(r["token"]))
        self.call("POST", "/api/%s/send" % r["room"], {"token": j["token"], "to": "sender", "data": {"type": "bye"}})
        st, _ = self.call("POST", "/api/%s/relay/%s/1" % (r["room"], j["peer"]), raw=b"x", headers=hdr(r["token"]))
        self.assertEqual(st, 410)                                                   # forgotten at once, pieces included
        self.call("POST", "/api/%s/close" % r["room"], {"token": r["token"]})
        time.sleep(34)                    # background sweeps only, no requests (other tests' rooms also time out by now)
        st, d = self.call("GET", "/api/health"); self.assertEqual(d["rooms"], 0)

    def test_short_links_never_fall_back_by_themselves(self):
        r = self.room("short", key="B" * 22, fallback=True); _, j = self.call("POST", "/api/%s/join" % r["room"], {})
        self.assertFalse(j["fallback"])

    def test_big_relay_transfer_is_not_cut_off_by_the_flood_limit(self):
        # ChatGPT's review: 238 x 1 MB pieces in under a minute hit the general 240/min limit and the transfer died
        r = self.room("relay"); _, j = self.call("POST", "/api/%s/join" % r["room"], {})
        hdr = {"X-Scaredy-Token": r["token"], "Content-Type": "application/octet-stream"}
        data = bytes(1024 * 1024)
        for n in range(300):
            st, _ = self.call("POST", "/api/%s/relay/%s/%d" % (r["room"], j["peer"], n), raw=data, headers=hdr)
            self.assertEqual(st, 200, "piece %d" % n)
            st, body = self.call("GET", "/api/%s/relay/%s/%d?token=%s" % (r["room"], j["peer"], n, j["token"]))
            self.assertEqual(len(body), len(data))
        self.call("POST", "/api/%s/close" % r["room"], {"token": r["token"]})

    def test_other_sites_cannot_post(self):
        st, _ = self.call("POST", "/api/rooms", {"mode": "direct"}, headers={"Origin": "https://evil.example"}); self.assertEqual(st, 403)

    # ---- agents and scripts: Direct only (2026-12-03) ----
    AGENT = {"name": "scaredy-agent", "version": "0.1.0"}

    def stats(self):
        with open(STATS_FILE) as f:
            return json.load(f)["days"][time.strftime("%Y-%m-%d", time.gmtime())]

    def test_agents_may_not_make_relay_or_short_rooms(self):
        for mode in ("relay", "short"):
            st, d = self.call("POST", "/api/rooms", {"mode": mode, "key": "a" * 22, "agent": self.AGENT})
            self.assertEqual((st, d.get("code")), (403, "direct_only"))
            st, d = self.call("POST", "/api/rooms", {"mode": mode, "key": "a" * 22}, headers={"Origin": ""})   # a script, no Origin
            self.assertEqual((st, d.get("code")), (403, "direct_only"))
        self.assertGreaterEqual(self.stats()["relay_refused"], 4)

    def test_agent_direct_room_never_falls_back(self):
        before = self.stats().get("rooms", 0) if os.path.exists(STATS_FILE) else 0
        r = self.room("direct", fallback=True, agent=self.AGENT)
        _, j = self.call("POST", "/api/%s/join" % r["room"], {})
        self.assertFalse(j["fallback"])
        st, d = self.call("POST", "/api/%s/send" % r["room"], {"token": r["token"], "to": j["peer"], "data": {"type": "relay", "n": 0}})
        self.assertEqual((st, d.get("code")), (403, "direct_only"))
        st, _ = self.call("POST", "/api/%s/relay/%s/0" % (r["room"], j["peer"]), raw=b"x",
                          headers={"X-Scaredy-Token": r["token"], "Content-Type": "application/octet-stream"})
        self.assertIn(st, (400, 403))
        s = self.stats(); self.assertEqual(s["rooms"], before + 1); self.assertGreaterEqual(s["clients"]["scaredy-agent 0.1.0"], 1)
        self.call("POST", "/api/%s/close" % r["room"], {"token": r["token"]})

    def test_agent_joining_a_human_room_is_never_switched_to_the_relay(self):
        r = self.room("direct", fallback=True)                                   # a person in a browser, fallback on
        _, j = self.call("POST", "/api/%s/join" % r["room"], {"agent": self.AGENT})
        self.assertFalse(j["fallback"])
        st, d = self.call("POST", "/api/%s/send" % r["room"], {"token": r["token"], "to": j["peer"], "data": {"type": "relay", "n": 0}})
        self.assertEqual((st, d.get("code")), (403, "direct_only"))
        _, j2 = self.call("POST", "/api/%s/join" % r["room"], {})               # a person can still be switched
        st, _ = self.call("POST", "/api/%s/send" % r["room"], {"token": r["token"], "to": j2["peer"], "data": {"type": "relay", "n": 0}})
        self.assertEqual(st, 200)
        self.call("POST", "/api/%s/close" % r["room"], {"token": r["token"]})

    def test_agent_in_a_relay_room_gets_no_pieces(self):
        r = self.room("relay")
        _, j = self.call("POST", "/api/%s/join" % r["room"], {"agent": self.AGENT})
        self.assertIn("direct_only", j)
        st, _ = self.call("POST", "/api/%s/relay/%s/0" % (r["room"], j["peer"]), raw=b"x",
                          headers={"X-Scaredy-Token": r["token"], "Content-Type": "application/octet-stream"})
        self.assertEqual(st, 403)
        st, _ = self.call("GET", "/api/%s/relay/%s/0?token=%s" % (r["room"], j["peer"], j["token"]))
        self.assertEqual(st, 403)
        self.call("POST", "/api/%s/close" % r["room"], {"token": r["token"]})

    def test_people_in_browsers_are_unchanged_and_uncounted(self):
        before = json.dumps(self.stats()) if os.path.exists(STATS_FILE) else ""
        r = self.room("relay"); r3 = self.room("short", key="b" * 22); r2 = self.room("direct", fallback=True)
        _, j = self.call("POST", "/api/%s/join" % r2["room"], {}); self.assertTrue(j["fallback"])
        after = json.dumps(self.stats()) if os.path.exists(STATS_FILE) else ""
        self.assertEqual(before, after)
        st, _ = self.call("POST", "/api/%s/report" % r2["room"], {"token": r2["token"], "event": "connected"})
        self.assertEqual(st, 403)                                               # only agents report
        for x in (r, r2, r3):
            self.call("POST", "/api/%s/close" % x["room"], {"token": x["token"]})

    def test_agent_reports_are_counted(self):
        r = self.room("direct", agent=self.AGENT)
        b = self.stats()
        for ev in ("connected", "sent", "sent", "received", "failed", "nonsense"):
            st, _ = self.call("POST", "/api/%s/report" % r["room"], {"token": r["token"], "event": ev}); self.assertEqual(st, 200)
        a = self.stats()
        d = lambda k: a.get(k, 0) - b.get(k, 0)
        self.assertEqual((d("connected"), d("files_sent"), d("files_received"), d("failed")), (1, 2, 1, 1))
        self.assertNotIn(r["room"], json.dumps(a))                              # counts only, never room ids
        self.call("POST", "/api/%s/close" % r["room"], {"token": r["token"]})


class BusyRelay(unittest.TestCase):
    """v7: when relay pieces hit their per-minute limit, the answer says how long to wait (ChatGPT's second review)."""
    @classmethod
    def setUpClass(cls):
        cls.port = free_port(); cls.base = "http://127.0.0.1:%d" % cls.port
        env = dict(os.environ, SCAREDY_PORT=str(cls.port), SCAREDY_ORIGINS=cls.base, SCAREDY_RELAY_PER_MINUTE="20")
        cls.proc = subprocess.Popen([sys.executable, SERVER], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(50):
            try:
                urllib.request.urlopen(cls.base + "/api/health", timeout=1); break
            except OSError:
                time.sleep(0.1)

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate(); cls.proc.wait(5)

    call = Scaredy.call
    room = Scaredy.room

    def test_busy_answer_says_how_long_to_wait(self):
        r = self.room("relay"); _, j = self.call("POST", "/api/%s/join" % r["room"], {})
        hdr = {"X-Scaredy-Token": r["token"], "Content-Type": "application/octet-stream"}
        for n in range(20):
            self.call("POST", "/api/%s/relay/%s/%d" % (r["room"], j["peer"], n % 8), raw=b"x", headers=hdr)
        req = urllib.request.Request(self.base + "/api/%s/relay/%s/0" % (r["room"], j["peer"]), data=b"x", method="POST",
                                     headers=dict(hdr, Origin=self.base))
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(req, timeout=10)
        e = cm.exception; d = json.loads(e.read())
        self.assertEqual((e.code, d["code"]), (429, "slow"))
        self.assertTrue(1 <= d["retry"] <= 61 and e.headers.get("Retry-After") == str(d["retry"]))
        st, _ = self.call("POST", "/api/%s/send" % r["room"], {"token": r["token"], "to": j["peer"], "data": {"type": "x"}})
        self.assertEqual(st, 200)                       # signalling has its own limit: still works
        # v8 (ChatGPT's third review): refused tries don't count, so waiting exactly as told is enough
        stop = threading.Event()
        def sender_page():                                                         # the sender's page keeps checking in
            while not stop.is_set():
                try:
                    self.call("GET", "/api/%s/poll?token=%s" % (r["room"], r["token"]))
                except OSError:                                                    # the test server is shutting down
                    return
        threading.Thread(target=sender_page, daemon=True).start(); self.addCleanup(stop.set)
        for _ in range(5):
            try:
                urllib.request.urlopen(urllib.request.Request(req.full_url, data=b"x", method="POST", headers=dict(hdr, Origin=self.base)), timeout=10)
            except urllib.error.HTTPError as e2:
                wait_for = json.loads(e2.read())["retry"]
        time.sleep(wait_for)
        st, d = self.call("POST", "/api/%s/relay/%s/0" % (r["room"], j["peer"]), raw=b"x", headers=hdr)
        self.assertNotEqual((st, d.get("code") if isinstance(d, dict) else None), (429, "slow"))   # past the limit (200, or "window" if their 8 slots are full)


if __name__ == "__main__":
    unittest.main(verbosity=2)
