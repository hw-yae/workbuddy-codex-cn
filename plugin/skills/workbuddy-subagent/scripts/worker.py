"""Portable, one-shot Codex worker for the WorkBuddy China bridge. Python 3.11+."""
import argparse
import contextlib
import hashlib
import hmac
import http.client
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import threading
import tomllib

HOST, PORT = "127.0.0.1", 10100
BASE = f"http://{HOST}:{PORT}/v1"
EFFORTS = {"minimal", "low", "medium", "high", "xhigh", "max", "ultra"}
ROLE = "你是 WorkBuddy 国内版文本子代理。只根据本次提供的任务和材料回答。不能访问文件、执行命令或调用工具。"
APP = Path(__file__).resolve().parents[3]
if APP.name == "plugin":
    APP = APP.parent


def runtime():
    return json.loads((APP / "runtime.json").read_text(encoding="utf-8-sig"))


def cli_path(config):
    """Use the installer-selected executable, or its current versioned sibling."""
    path = Path(config["codex"])
    if path.is_absolute() and path.is_file():
        return path
    root = (Path(os.environ["LOCALAPPDATA"]) / "OpenAI/Codex/bin").resolve()
    candidates = [p for p in root.glob("*/codex.exe")
                  if p.is_file() and p.resolve().is_relative_to(root)]
    if not candidates:
        raise RuntimeError("找不到 Codex CLI，请更新安装路径。")
    return max(candidates, key=lambda p: p.stat().st_mtime_ns)


def _key(app):
    key = (Path(app or APP) / "state/gateway.key").read_text(encoding="ascii").strip()
    if not re.fullmatch("[0-9a-f]{64}", key):
        raise ValueError("invalid gateway key")
    return key


def _json(response, maximum):
    raw = response.read(maximum + 1)
    if len(raw) > maximum:
        raise ValueError("oversized gateway response")
    value = json.loads(raw)
    if not isinstance(value, dict):
        raise ValueError("unexpected gateway response")
    return value


def _request(app, timeout, route=None, payload=None):
    key = _key(app)
    challenge = secrets.token_hex(32)
    proof = hmac.new(key.encode(), b"wb-bridge:" + challenge.encode(), hashlib.sha256).hexdigest()
    # Only the nonce goes to an unverified listener. Never reconnect or follow
    # redirects between the unauthenticated challenge and the private request.
    with contextlib.closing(http.client.HTTPConnection(HOST, PORT, timeout=timeout)) as conn:
        conn.request("GET", "/healthz?challenge=" + challenge)
        conn.auto_open = False
        with conn.getresponse() as res:
            health = _json(res, 16384)
            if (res.status != 200 or health.get("ok") is not True
                    or not hmac.compare_digest(proof, str(health.pop("proof", "")))):
                raise ValueError("gateway identity mismatch")
        if not route:
            return health
        if conn.sock is None:
            raise OSError("gateway did not keep verification connection open")
        headers = {"Authorization": "Bearer " + key}
        data = None
        if payload is not None:
            data = json.dumps(payload, ensure_ascii=False).encode()
            headers["Content-Type"] = "application/json"
        conn.request("POST" if data else "GET", route, data, headers)
        with conn.getresponse() as res:
            obj = _json(res, 16 * 1024 * 1024)
            if res.status != 200:
                reason = obj.get("error")
                code = reason.get("type") if isinstance(reason, dict) else None
                kinds = {"channel_reject", "session_dead", "account_restricted", "invalid_params",
                         "soft_rate", "hard_credit", "unknown_model", "token_limit", "unauthorized"}
                raise RuntimeError(f"WorkBuddy 请求失败，错误 {code if code in kinds else res.status}。")
            return obj


def verified_health(app=None, timeout=2):
    """Verify the running service. Only a connection refusal indicates a free port."""
    try:
        return _request(app, timeout)
    except http.client.HTTPException as exc:
        raise ValueError("invalid health response") from exc


def gateway_json(route, app=None, timeout=30):
    if route not in ("/v1/catalog", "/v1/models"):
        raise ValueError("unsupported route")
    return _request(app, timeout, route)


def catalog(config):
    cfg = Path(config["codex_home"]) / "config.toml"
    conf = tomllib.loads(cfg.read_text(encoding="utf-8-sig"))
    if not conf.get("plugins", {}).get("wb-cn@workbuddy-cn", {}).get("enabled"):
        raise RuntimeError("WorkBuddy 国内版插件尚未启用。")
    provider = conf["model_providers"]["workbuddy_cn"]
    if (provider.get("base_url") != BASE or provider.get("model_catalog_url") != BASE + "/catalog"
            or provider.get("requires_openai_auth", True)):
        raise RuntimeError("请检查本机 WorkBuddy 网关配置。")
    rows = gateway_json("/v1/catalog")["models"]
    return {m["slug"]: m for m in rows if re.fullmatch(r"wb/[A-Za-z0-9._/-]+", m.get("slug", ""))}


def effort_for(row, requested):
    levels = [x.get("effort") if isinstance(x, dict) else x
              for x in row.get("supported_reasoning_levels", [])]
    levels = [x for x in levels if x in EFFORTS]
    default = row.get("default_reasoning_level")
    if not levels and default in EFFORTS:
        levels = [default]
    if requested and requested not in levels:
        raise RuntimeError("模型未列出该思考强度。可用档位为 " + (", ".join(levels) or "默认"))
    return requested or (default if default in levels else next(iter(levels), None))


class TextOnly(http.server.BaseHTTPRequestHandler):
    """One temporary bearer per job. No Codex metadata or tool requests cross this boundary."""
    def log_message(self, *args):
        pass

    def do_POST(self):
        job = self.server
        if (self.path != "/v1/responses" or self.headers.get("Origin") or job.submitted
                or self.headers.get("Authorization") != "Bearer " + job.token):
            self.send_error(403)
            return
        n = int(self.headers.get("Content-Length", "0"))
        if n <= 0 or n > 16 * 1024 * 1024 or self.headers.get("Content-Encoding", "identity") != "identity":
            self.send_error(400)
            return
        body = json.loads(self.rfile.read(n))
        if body.get("model") != job.model:
            self.send_error(400)
            return
        job.submitted = True
        payload = dict(model=job.model, stream=False, instructions=ROLE, input=job.task)
        if job.effort:
            payload["reasoning"] = {"effort": job.effort}
        try:
            response = _request(APP, 135, "/v1/responses", payload)
            if response.get("status") != "completed" or response.get("model") != job.model:
                raise RuntimeError("WorkBuddy 未完成指定模型的回复。")
            output = response["output"]
            if any(item["type"] not in {"message", "reasoning"} for item in output):
                raise RuntimeError("子任务返回了非文本操作，已拒绝执行。")
            messages = [item for item in output if item["type"] == "message"]
            if not messages or any(item["role"] != "assistant" or not item["content"]
                                   or any(c["type"] != "output_text" for c in item["content"])
                                   for item in messages):
                raise RuntimeError("子任务未返回文本。")
            response["output"] = messages
            events = [{"type": "response.created", "response": dict(response, status="in_progress", output=[])}]
            events.extend({"type": "response.output_item.done", "output_index": i, "item": item}
                          for i, item in enumerate(messages))
            events.append({"type": "response.completed", "response": response})
            buf = "".join("event: " + e["type"] + "\ndata: " + json.dumps(e) + "\n\n" for e in events).encode()
        except (OSError, ValueError, KeyError, TypeError, RuntimeError, http.client.HTTPException) as exc:
            job.failure = str(exc) if isinstance(exc, RuntimeError) else "网关不可用或回复无效。"
            self.send_error(502)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(buf)))
        self.end_headers()
        self.wfile.write(buf)


def run_child(config, row, task, effort):
    if not task.strip() or len(task) > 65000:
        raise RuntimeError("请传入一项完整任务，最多 65000 个字符。")
    exe = cli_path(config)
    model = row["slug"]
    with tempfile.TemporaryDirectory(prefix="wb-job-") as d, http.server.HTTPServer((HOST, 0), TextOnly) as job:
        job.token, job.task, job.effort = secrets.token_hex(32), task, effort
        job.submitted, job.failure, job.model = False, "", model
        folder = Path(d)
        dest, home = folder / "job", folder / "config"
        dest.mkdir()
        home.mkdir()
        (dest / ".git").mkdir()
        allowed = "TMP TEMP PATH SYSTEMROOT PATHEXT COMSPEC PROGRAMFILES PROGRAMDATA WINDIR".split()
        env = {k: v for k, v in os.environ.items() if k.upper() in allowed}
        env.update(CODEX_HOME=str(home), WB_LOCAL_KEY=job.token, NO_PROXY="127.0.0.1,localhost",
                   HOME=d, USERPROFILE=d, APPDATA=d, LOCALAPPDATA=d)
        catalog_path = home / "catalog.json"
        catalog_path.write_text(json.dumps({"models": [row]}), encoding="utf-8")
        reasoning = f'model_reasoning_effort = "{effort}"' if effort else ""
        (home / "config.toml").write_text(f'''model = "{model}"
model_provider = "workbuddy_cn"
model_catalog_json = {json.dumps(catalog_path.as_posix())}
{reasoning}
sandbox_mode = "read-only"
approval_policy = "never"
developer_instructions = {json.dumps(ROLE)}
[features]
plugins = false
apps = false
memories = false
multi_agent = false
shell_tool = false
unified_exec = false
image_generation = false
[model_providers.workbuddy_cn]
name = "WorkBuddy CN"
base_url = "http://{HOST}:{job.server_port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
env_key = "WB_LOCAL_KEY"
stream_max_retries = 0
request_max_retries = 0
''', encoding="utf-8")
        cmd = [exe, "--no-daemon", "exec", "--ephemeral", "--no-read-memories", "--skip-git-repo-check",
               "--web-search", "disabled", "--sandbox", "read-only", "--json", "-"]
        threading.Thread(target=job.serve_forever, daemon=True).start()
        try:
            p = subprocess.run(cmd, env=env, cwd=dest, input=task.encode(), capture_output=True,
                               timeout=165, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        finally:
            job.shutdown()
        if job.failure:
            raise RuntimeError(job.failure)
        lines = []
        for raw in p.stdout.splitlines():
            with contextlib.suppress(ValueError):
                lines.append(json.loads(raw))
        messages = [e["item"]["text"] for e in lines if e.get("type") == "item.completed"
                    and e.get("item", {}).get("type") == "agent_message"]
        if (p.returncode or not job.submitted or not messages
                or not any(e.get("type") == "turn.completed" for e in lines)):
            raise RuntimeError("Codex 子任务未完成，未改用其他模型。")
        return messages[-1].replace(job.token, "[redacted]").replace(_key(APP), "[redacted]")


def main():
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--list", action="store_true")
    group.add_argument("--model")
    group.add_argument("--health", action="store_true")
    parser.add_argument("--effort", choices=sorted(EFFORTS))
    args = parser.parse_args()
    if args.health:
        verified_health()
        return
    config = runtime()
    rows = catalog(config)
    if args.list:
        for slug, row in rows.items():
            print(slug, " ", row["display_name"])
        return
    slug = "wb/" + args.model.strip().removeprefix("wb/")
    if slug not in rows:
        raise RuntimeError("指定模型不在国内版目录中。用 --list 查看当前可用 ID。")
    effort = effort_for(rows[slug], args.effort)
    result = run_child(config, rows[slug], sys.stdin.buffer.read(260004).decode("utf-8-sig"), effort)
    print(json.dumps({"provider": "workbuddy_cn", "model": slug, "result": result}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except ConnectionRefusedError:
        print("WorkBuddy 网关未启动。", file=sys.stderr)
        sys.exit(3)
    except subprocess.TimeoutExpired:
        sys.exit("WorkBuddy 子任务超时，已停止等待。")
    except RuntimeError as exc:
        sys.exit(str(exc))
    except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException):
        sys.exit("无法验证 WorkBuddy 网关、配置或账号授权，请检查安装与登录。")
