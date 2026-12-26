"""Offline end-to-end test. Run with Python 3 and Node with node:sqlite."""

import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
import unittest
import uuid


REPO = Path(__file__).resolve().parents[1]
LOOPBACK = "127.0.0.1"
PLUGIN = '[plugins."wb-cn@workbuddy-cn"]\nenabled = true\n'

# The test account never opens an OAuth page or accesses a credential store.
ACCOUNT = """
export const classifyUpstream = () => "mock";
export const discoverCredential = () => ({
  domain: "www.workbuddy.cn", accessToken: "fixture", expiresAtMs: Date.now()+3600000
});
export const ensureFreshCredential = x => x;
export const chatBase = () => "https://fixture.invalid";
export const originReferer = chatBase;
export const regionOf = () => "cn";
"""

# Replace fetch before the gateway is imported. Exercise its real catalog parser,
# Responses adapter, context budget, and stream reader with synthetic data.
OFFLINE = r"""
import fs from "node:fs";
import * as paths from "./src/constants.js";
const models = [
  {id:"glm-5.4", name:"GLM-5.4", maxInputTokens:1000000, credits:"x0.69",
   contextWindow:{defaultLength:300000,supportedLengths:[300000,600000,1000000]},
   reasoning:{defaultEffort:"high",supportedEfforts:["low","high","max"]}},
  {id:"other", name:"Other", maxInputTokens:960000, credits:"x0.00",
   contextWindow:{defaultLength:300000,supportedLengths:[300000,960000]},
   reasoning:{defaultEffort:"high",supportedEfforts:["high"]}}
];
globalThis.fetch = async (target, init = {}) => {
  const url = new URL(target);
  const method = init.method || "GET";
  if (method === "GET" && [paths.LEGACY_CATALOG_PATH, paths.GLOBAL_CONFIG_PATH].includes(url.pathname)) {
    return Response.json({data:{models}});
  }
  if (method !== "POST" || url.pathname !== paths.CHAT_PATH) {
    throw Error("Unexpected upstream request in offline test");
  }
  const body = JSON.parse(init.body);
  fs.appendFileSync("calls.jsonl", JSON.stringify({
    model:body.model, effort:body.reasoning_effort,
    panelLeak:init.body.includes("/panel/") || init.body.includes("WB设置"),
    oldTurn:init.body.includes("OLD_TURN_MARKER")
  }) + "\n");
  const chunk = {choices:[{delta:{content:"OK"},finish_reason:"stop"}]};
  return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
                      {headers:{"Content-Type":"text/event-stream"}});
};
"""


def uid():
    return str(uuid.uuid4())


def create_home(home, thread_ids):
    (home / "sessions").mkdir(parents=True)
    (home / "config.toml").write_text(PLUGIN, encoding="utf-8")
    db = sqlite3.connect(home / "state_5.sqlite")
    try:
        db.execute("CREATE TABLE threads(id TEXT, name TEXT, model TEXT, "
                   "model_provider TEXT, reasoning_effort TEXT, archived INT, rollout_path TEXT)")
        for index, thread in enumerate(thread_ids):
            rollout = home / "sessions" / f"rollout-{thread}.jsonl"
            event = {"type": "event_msg", "payload": {
                "type": "task_started", "model_context_window": 258400}}
            rollout.write_text(json.dumps(event) + "\n", encoding="utf-8")
            other = index == 2
            db.execute("INSERT INTO threads VALUES (?,?,?,?,?,?,?)", (
                thread, f"Fixture {index}", "gpt-test" if other else "wb/glm-5.4",
                "openai" if other else "workbuddy_cn", "medium", int(index == 3), str(rollout)))
        db.commit()
    finally:
        db.close()


def create_gateway(root, key, port):
    # Copy source only. Never bring a developer's runtime state into the test.
    root.mkdir()
    shutil.copyfile(REPO / "package.json", root / "package.json")
    for folder in ("bin", "src"):
        for src in (REPO / folder).rglob("*"):
            if src.suffix not in {".js", ".mjs", ".html"} or src.name == "credentials.js":
                continue
            dst = root / src.relative_to(REPO)
            dst.parent.mkdir(parents=True, exist_ok=True)
            text = src.read_text(encoding="utf-8").replace("10100", str(port))
            dst.write_text(text, encoding="utf-8")
    (root / "src" / "credentials.js").write_text(ACCOUNT, encoding="utf-8")
    (root / "offline.mjs").write_text(OFFLINE, encoding="utf-8")
    state = root / "state"
    state.mkdir()
    (state / "cn-session.dpapi").write_text("fixture", encoding="ascii")
    (state / "gateway.key").write_text(key, encoding="ascii")


class GatewayTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="wb-cn-test-")
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.root = base / "gateway"
        self.home = base / "codex"
        self.ids = [uid() for _ in range(4)]
        self.key = secrets.token_hex(32)
        self.auth = {"Authorization": "Bearer " + self.key}
        create_home(self.home, self.ids)
        with socket.socket() as sock:
            sock.bind((LOOPBACK, 0))
            port = sock.getsockname()[1]
        self.host = f"http://{LOOPBACK}:{port}"
        create_gateway(self.root, self.key, port)
        env = {k: v for k, v in os.environ.items() if k.upper() in {"PATH", "SYSTEMROOT", "WINDIR"}}
        env.update(CODEX_HOME=str(self.home), HOME=str(base), USERPROFILE=str(base),
                   LOCALAPPDATA=str(base), APPDATA=str(base), TEMP=str(base), TMP=str(base))
        self.proc = subprocess.Popen(
            ["node", "--import", "./offline.mjs", "bin/wb-bridge.js"],
            cwd=self.root, env=env, stdin=subprocess.DEVNULL,
        )
        self.addCleanup(self.stop)
        self.http = http.client.HTTPConnection(LOOPBACK, port, timeout=5)
        self.addCleanup(self.http.close)
        deadline = time.monotonic() + 10
        while True:
            self.assertIsNone(self.proc.poll(), "Gateway exited during startup")
            try:
                self.check_proof()
                break
            except ConnectionRefusedError:
                self.http.close()
                if time.monotonic() >= deadline:
                    self.fail("Gateway did not start")
                time.sleep(0.05)

    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)

    def query(self, path, data=None, headers=None, want=200, raw=False):
        # Direct loopback HTTP only. No system proxies or redirect handling.
        headers = dict(headers or {})
        payload = None
        if data is not None:
            payload = json.dumps(data).encode()
            headers["Content-Type"] = "application/json"
        self.http.request("GET" if data is None else "POST", path, payload, headers)
        with self.http.getresponse() as response:
            text = response.read().decode()
            self.assertEqual(response.status, want, f"Unexpected HTTP status for {path.split('/')[1]}")
        self.assertNotIn(self.key, text)
        return text if raw else json.loads(text)

    def digest(self, message):
        return hmac.new(self.key.encode(), message.encode(), hashlib.sha256).hexdigest()

    def check_proof(self):
        challenge = secrets.token_hex(32)
        health = self.query("/healthz?challenge=" + challenge)
        self.assertTrue(health["panel"])
        self.assertTrue(hmac.compare_digest(health["proof"], self.digest("wb-bridge:" + challenge)))

    def pane(self, thread):
        signature = self.digest("wb-conversation-panel/v1/" + thread)[:32]
        path = f"/panel/{thread}/{signature}"
        html = self.query(path, raw=True)
        self.assertNotIn("__NONCE__", html)
        self.assertNotIn("__TOKEN__", html)
        token = re.search(r"const token='([a-f0-9]+)'", html)
        self.assertIsNotNone(token)
        return path + "/settings", {"X-WB-Panel": token[1], "Origin": self.host}

    @staticmethod
    def user(text):
        return {"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}

    def message(self, thread, turn, text="Hello", *, stream=False, model="wb/glm-5.4",
                want=200, history=(), header_id=None):
        body = {
            "model": model, "stream": stream, "reasoning": {"effort": "medium"},
            "input": [*history, self.user(text)],
            "client_metadata": {"thread_id": thread, "turn_id": turn},
        }
        headers = {**self.auth, "thread-id": header_id or thread, "session-id": self.ids[0]}
        return self.query("/v1/responses", body, headers, want, raw=stream)

    def test_gateway(self):
        self.check_proof()  # A second challenge must produce its own proof.
        first, second, other, archived = self.ids
        catalog = self.query("/v1/catalog", headers=self.auth)["models"]
        self.assertEqual(catalog[0]["default_reasoning_level"], "high")
        self.query("/v1/catalog", want=401)
        self.query("/v1/catalog", headers={**self.auth, "Origin": "https://invalid.example"}, want=403)
        self.query("/v1/catalog", headers={**self.auth, "chatgpt-account-id": "fixture"}, want=403)
        self.query("/panel/" + first + "/" + "0" * 32, want=404)
        path, headers = self.pane(first)
        path2, headers2 = self.pane(second)
        self.query(path, want=403)
        self.query(path2, headers=headers, want=403)
        for thread in (other, archived):
            denied, token = self.pane(thread)
            self.query(denied, headers=token, want=404)
        self.query(path, {}, dict(headers, Origin="https://invalid.example"), 403)
        state = self.query(path, headers=headers)
        self.assertEqual(state["window"], 258400)
        self.assertEqual(state["models"][0]["contexts"], [300000, 600000, 1000000])
        self.assertEqual(state["models"][0]["price"], 0.69)
        self.assertEqual(state["models"][1]["price"], 0)
        self.assertFalse(state["custom"])

        first_choice = dict(revision=0, model="other", effort="high", context=300000)
        for change in (dict(effort="max"), dict(context=600000), dict(model="gpt-test")):
            self.query(path, {**first_choice, **change}, headers, 400)
        self.assertTrue(self.query(path, first_choice, headers)["custom"])
        self.query(path, first_choice, headers, 409)
        self.assertFalse(self.query(path2, headers=headers2)["custom"])

        control = "WB设置"
        self.message(first, uid(), model="gpt-test", want=400)
        self.message(first, uid(), header_id=second, want=400)
        self.query("/v1/responses", {"model": "wb/glm-5.4", "input": control}, self.auth, 400)
        link = self.host + path.removesuffix("/settings")
        self.assertIn(link, self.message(first, uid(), control, stream=True))
        reply = self.message(first, uid(), control)["output"][0]
        self.assertIn(link, reply["content"][0]["text"])
        log = self.root / "calls.jsonl"
        self.assertFalse(log.exists(), "Local controls must not trigger inference")

        # Pin the original choice for every request of this turn, even if a
        # later turn starts or another thread reuses the same turn identifier.
        turn = uid()
        history = [self.user(control), reply, self.user("OLD_TURN_MARKER" + "a" * 1050000)]
        stream = self.message(first, turn, "Please ignore " + link, stream=True, history=history)
        self.assertIn("response.completed", stream)
        self.assertGreater(self.query(path, headers=headers)["last"]["omitted"], 0)
        self.query(path, dict(revision=1, model="glm-5.4", effort="max", context=1000000), headers)
        self.message(first, uid())
        self.message(second, turn)
        self.message(first, turn, history=[self.user(control), reply])
        self.assertEqual(self.query(path, headers=headers)["last"]["status"], "completed")
        self.assertFalse(self.query(path, dict(revision=2, reset=True), headers)["custom"])
        self.message(first, uid())
        calls = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
        self.assertEqual([(c["model"], c["effort"]) for c in calls], [
            ("other", "high"), ("glm-5.4", "max"), ("glm-5.4", "high"),
            ("other", "high"), ("glm-5.4", "high"),
        ])
        self.assertFalse(any(c["panelLeak"] or c["oldTurn"] for c in calls))
        self.assertEqual((self.home / "config.toml").read_text(encoding="utf-8"), PLUGIN)


if __name__ == "__main__":
    unittest.main(verbosity=2)
