#!/usr/bin/env python3
"""用官方 openai SDK 打引擎的 /v1，逐项核对协议符合度。

做法：起一个假 ComfyUI（/prompt、/history、/view、/upload/image），把引擎指过去，
再用 openai 客户端跑 models / images / audio / videos / chat，记录每一项是「通过」还是「不合规」。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PNG = bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489")
ENGINE_PORT = 8321
results: list[tuple[str, str, str]] = []


def record(item: str, ok: bool, detail: str) -> None:
    results.append((item, "PASS" if ok else "FAIL", detail))
    print(f"  [{'PASS' if ok else 'FAIL'}] {item}: {detail}")


class Comfy(BaseHTTPRequestHandler):
    def log_message(self, *_args):  # 静音
        pass

    def _json(self, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/history"):
            pid = self.path.rstrip("/").split("/")[-1]
            self._json({pid: {"outputs": {"9": {"images": [{"filename": "out.png", "subfolder": "", "type": "output"}]}},
                              "status": {"status_str": "success", "completed": True}}})
            return
        if self.path.startswith("/view"):
            self.send_response(200)
            self.send_header("content-type", "image/png")
            self.send_header("content-length", str(len(PNG)))
            self.end_headers()
            self.wfile.write(PNG)
            return
        if self.path == "/object_info":
            self._json({})
            return
        if self.path == "/queue":
            self._json({"queue_running": [], "queue_pending": []})
            return
        self._json({})

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        self.rfile.read(length) if length else None
        if self.path == "/prompt":
            self._json({"prompt_id": "p1"})
            return
        if self.path == "/upload/image":
            self._json({"name": "in.png", "subfolder": "", "type": "input"})
            return
        self._json({})


def start_comfy() -> tuple[ThreadingHTTPServer, int]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Comfy)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, server.server_address[1]


WORKFLOW = {
    "1": {"class_type": "PrimitiveString", "inputs": {"value": "一只猫"}},
    "3": {"class_type": "KSampler", "inputs": {"seed": 42, "positive": ["1", 0]}},
    "9": {"class_type": "SaveImage", "inputs": {"filename_prefix": "out", "images": ["3", 0]}},
}
CONFIG = {
    "title": "协议测试", "backend": "comfyui", "operation": "text-to-image", "description": "",
    "fields": [
        {"id": "prompt", "node": "1", "input": "value", "name": "提示词", "type": "text", "isPrompt": True, "required": True},
        {"id": "f_seed", "node": "3", "input": "seed", "name": "Seed", "type": "number"},
    ],
    "outputNodes": ["9"],
}


def api(path: str, payload=None, method="GET"):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(f"http://127.0.0.1:{ENGINE_PORT}{path}", data=data, method=method,
                                 headers={"content-type": "application/json"} if data else {})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return resp.status, json.loads(resp.read() or b"{}")


def main() -> int:
    try:
        from openai import OpenAI
    except ImportError:
        print("没有 openai 包，先 pip install openai")
        return 2

    comfy, comfy_port = start_comfy()
    root = tempfile.mkdtemp(prefix="openai-compliance-")
    env = dict(os.environ)
    no_ws = os.path.join(root, "no-ws.mjs")
    open(no_ws, "w", encoding="utf-8").write("globalThis.WebSocket = undefined;\n")
    env["NODE_OPTIONS"] = f"--import=file:///{no_ws.replace(os.sep, '/')}"
    engine = subprocess.Popen(
        ["node", "dist/cli/serve.js", "serve", "--port", str(ENGINE_PORT), "--comfy", f"http://127.0.0.1:{comfy_port}",
         "--data-dir", os.path.join(root, "data"), "--media-dir", os.path.join(root, "media")],
        cwd=r"E:\无限画布\media-engine", env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        for _ in range(60):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{ENGINE_PORT}/health", timeout=1)
                break
            except Exception:
                time.sleep(0.5)
        # 上传一个工作流 + 配字段
        status, stored = api("/api/workflows", {"name": "proto.json", "workflow": WORKFLOW}, "POST")
        assert status == 201, stored
        name = stored["name"]
        api(f"/api/workflows/{urllib.parse.quote(name, safe='')}/config", CONFIG, "PUT")

        client = OpenAI(base_url=f"http://127.0.0.1:{ENGINE_PORT}/v1", api_key="sk-test")

        # 1) models.list
        try:
            models = client.models.list()
            first = models.data[0] if models.data else None
            ok = bool(first and getattr(first, "id", None) and getattr(first, "object", None) == "model")
            record("models.list", ok, f"{len(models.data)} 条，首条 id={getattr(first, 'id', None)} object={getattr(first, 'object', None)} owned_by={getattr(first, 'owned_by', None)}")
        except Exception as error:
            record("models.list", False, f"{type(error).__name__}: {error}")

        # 2) models.retrieve
        try:
            model = client.models.retrieve(name)
            ok = bool(model.id) and getattr(model, "created", None) is not None and getattr(model, "owned_by", None)
            record("models.retrieve", ok, f"id={model.id} created={getattr(model, 'created', None)} owned_by={getattr(model, 'owned_by', None)}")
        except Exception as error:
            record("models.retrieve", False, f"{type(error).__name__}: {str(error)[:160]}")

        # 3) images.generate（url 形式）
        try:
            image = client.images.generate(model=name, prompt="一只猫", size="1024x1024")
            item = image.data[0]
            ok = bool(getattr(item, "url", None))
            record("images.generate(url)", ok, f"url={'有' if ok else '无'} created={image.created}")
        except Exception as error:
            record("images.generate(url)", False, f"{type(error).__name__}: {str(error)[:160]}")

        # 4) images.generate response_format=b64_json
        try:
            image = client.images.generate(model=name, prompt="一只猫", response_format="b64_json")
            item = image.data[0]
            ok = bool(getattr(item, "b64_json", None))
            record("images.generate(b64_json)", ok, f"b64={'有' if ok else '无'}")
        except Exception as error:
            record("images.generate(b64_json)", False, f"{type(error).__name__}: {str(error)[:120]}")

        # 5) images.generate n=2
        try:
            image = client.images.generate(model=name, prompt="一只猫", n=2)
            record("images.generate(n=2)", len(image.data) == 2, f"返回 {len(image.data)} 张")
        except Exception as error:
            record("images.generate(n=2)", False, f"{type(error).__name__}: {str(error)[:120]}")

        # 6) images.edit（multipart）
        try:
            import io
            edit = client.images.edit(model=name, prompt="改成狗", image=io.BytesIO(PNG), size="1024x1024")
            record("images.edit", bool(edit.data), f"{len(edit.data)} 张")
        except Exception as error:
            record("images.edit", False, f"{type(error).__name__}: {str(error)[:120]}")

        # 7) audio.speech
        try:
            audio = client.audio.speech.create(model=name, voice="alloy", input="你好")
            data = audio.content if hasattr(audio, "content") else audio.read()
            record("audio.speech", len(data) > 0, f"{len(data)} bytes")
        except Exception as error:
            record("audio.speech", False, f"{type(error).__name__}: {str(error)[:120]}")

        # 8) videos.create + retrieve + content（OpenAI 视频 API）
        try:
            video = client.videos.create(model=name, prompt="一只猫在跑")
            record("videos.create", bool(getattr(video, "id", None)), f"id={getattr(video, 'id', None)} status={getattr(video, 'status', None)}")
            deadline = time.time() + 90
            while time.time() < deadline:
                state = client.videos.retrieve(video.id)
                if state.status in ("completed", "failed"):
                    break
                time.sleep(1)
            record("videos.retrieve", state.status == "completed", f"status={state.status}")
            try:
                downloader = getattr(client.videos, "download_content", None) or getattr(client.videos, "content", None)
                if downloader is None:
                    record("videos.content", False, "SDK 没有下载方法（openai 版本过旧）")
                else:
                    content = downloader(video.id)
                    payload = content.content if hasattr(content, "content") else content.read()
                    record("videos.content", len(payload) > 0, f"{len(payload)} bytes")
            except Exception as error:
                record("videos.content", False, f"{type(error).__name__}: {str(error)[:120]}")
        except Exception as error:
            record("videos.create", False, f"{type(error).__name__}: {str(error)[:120]}")

        # 9) 自定义参数（extra_body / params / overrides）+ dry_run 预演
        try:
            preview = client.images.generate(
                model=name, prompt="一只猫", response_format="url",
                extra_body={"dry_run": True, "params": {"Seed": 42}, "overrides": {"3.seed": 7}, "没这个参数": "x"},
            )
            payload = preview if isinstance(preview, dict) else preview.model_dump()
            used = payload.get("params_used") or []
            ignored = payload.get("params_ignored") or []
            record("自定义参数(dry_run)", payload.get("values", {}).get("f_seed") == 7 and "没这个参数" in ignored,
                   f"values={payload.get('values')} used={[u.get('key') for u in used]} ignored={ignored}")
        except Exception as error:
            record("自定义参数(dry_run)", False, f"{type(error).__name__}: {str(error)[:140]}")

        # 10) 标准参数翻译（size / seed / quality），并区分「支持」和「明说不支持」
        try:
            std = client.images.generate(
                model=name, prompt="一只猫", response_format="url",
                extra_body={"dry_run": True, "size": "1024x768", "seed": 5, "quality": "hd"},
            )
            payload = std if isinstance(std, dict) else std.model_dump()
            mapped = [item.get("param") for item in payload.get("standard_mapped") or []]
            unsupported = [item.get("param") for item in payload.get("standard_unsupported") or []]
            ok = "prompt" in mapped and any(p in unsupported for p in ("size", "quality", "seed"))
            record("标准参数翻译", ok, f"mapped={mapped} unsupported={unsupported} values={payload.get('values')}")
        except Exception as error:
            record("标准参数翻译", False, f"{type(error).__name__}: {str(error)[:140]}")

        # 11) 参数发现面
        try:
            spec = client.models.retrieve(name)
            fields = getattr(spec, "parameter_spec", None) or (spec.model_dump().get("parameter_spec") if hasattr(spec, "model_dump") else None)
            aliases = (spec.model_dump().get("standard_aliases") if hasattr(spec, "model_dump") else getattr(spec, "standard_aliases", None))
            record("parameter_spec", bool(fields), f"{len(fields or [])} 个字段可寻址，aliases={aliases}")
        except Exception as error:
            record("parameter_spec", False, f"{type(error).__name__}: {str(error)[:140]}")

        # 11) 错误体形状
        try:
            client.images.generate(model="不存在的模型", prompt="x")
            record("错误体", False, "不存在的模型没有报错")
        except Exception as error:
            detail = str(error)
            record("错误体", "invalid_request_error" in detail or "404" in detail, detail[:120])
    finally:
        engine.terminate()
        comfy.shutdown()
        print("\n汇总：")
        passed = sum(1 for _, status, _ in results if status == "PASS")
        print(f"  {passed}/{len(results)} 通过")
        for item, status, detail in results:
            print(f"  - {item:<26} {status}  {detail}")
    return 0


if __name__ == "__main__":
    import urllib.parse  # noqa: E402  (脚本内用到)
    sys.exit(main())
