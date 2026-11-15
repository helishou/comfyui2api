"""把画布的工作流库与字段配置搬进引擎，并逐条核对两边一致。

为什么直接写文件 + 调 API 而不是用上传接口：上传会按约定把非内置工作流塞进
custom/，名字会变；这里要两边名字逐一对应，所以按画布原样镜像目录结构。
"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import urllib.parse
import urllib.request

CANVAS_DATA = os.path.expanduser("~/.infinite-canvas")
CANVAS_DB = os.path.join(CANVAS_DATA, "runtime.sqlite")
CANVAS_WORKFLOWS = os.path.join(CANVAS_DATA, "workflows")
ENGINE_DATA = os.path.expanduser("~/.media-engine")
ENGINE_WORKFLOWS = os.path.join(ENGINE_DATA, "workflows")
BASE = os.environ.get("ENGINE_BASE", "http://127.0.0.1:8300")
TOKEN = os.environ.get("MEDIA_ENGINE_TOKEN", "")


def call(method: str, path: str, body=None):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {"content-type": "application/json"}
    if TOKEN:
        headers["authorization"] = f"Bearer {TOKEN}"
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=60) as response:
        return json.loads(response.read().decode("utf-8"))


def parse(raw, fallback):
    if raw in (None, "", "null"):
        return fallback
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return fallback


def copy_workflows() -> list[str]:
    copied: list[str] = []
    for root, _dirs, files in os.walk(CANVAS_WORKFLOWS):
        for name in files:
            if not name.endswith(".json"):
                continue
            source = os.path.join(root, name)
            relative = os.path.relpath(source, CANVAS_WORKFLOWS).replace(os.sep, "/")
            target = os.path.join(ENGINE_WORKFLOWS, relative.replace("/", os.sep))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.copy2(source, target)
            copied.append(relative)
    return sorted(copied)


def push_configs() -> list[tuple[str, str]]:
    connection = sqlite3.connect(CANVAS_DB)
    rows = connection.execute(
        "select name, title, backend, description, operation, fields_json, media_inputs_json, mini_cards_json, "
        "output_nodes_json, preview_node_id, duration_target_json, runninghub_profile_id, run_target from workflow_configs"
    ).fetchall()
    results: list[tuple[str, str]] = []
    for name, title, backend, description, operation, fields, media, mini, out_nodes, preview, duration, rh_profile, run_target in rows:
        config = {
            "title": title or name,
            "backend": backend or "",
            "description": description or "",
            "operation": operation or "",
            "fields": parse(fields, []),
            "mediaInputs": parse(media, {}),
            "miniCards": parse(mini, {}),
            # 画布 raw 空串 = 从未配置；用 null 让引擎存回空串（[] 表示用户显式清空，语义不同）
            "outputNodes": parse(out_nodes, []) if out_nodes else None,
            "previewNodeId": preview or "",
            "durationTarget": parse(duration, None),
            "runningHubProfileId": rh_profile or "",
            "runTarget": run_target or "local",
        }
        try:
            call("PUT", f"/api/workflows/{urllib.parse.quote(name, safe='')}/config", config)
            results.append((name, "ok"))
        except Exception as error:  # 单条失败不能中断整批
            results.append((name, f"ERR {error}"))
    return results


def verify() -> dict:
    """逐条比对：两边都用各自的读接口（同一套读时规则），比 12 个配置键。"""
    canvas_token = json.load(open(os.path.join(CANVAS_DATA, "backend.json"), encoding="utf-8")).get("token", "")

    def canvas_get(path):
        return json.loads(urllib.request.urlopen(f"http://127.0.0.1:17370{path}?token={canvas_token}", timeout=60).read())

    canvas_list = [item["name"] for item in canvas_get("/api/workflows")["workflows"]]
    engine_list = [item["name"] for item in call("GET", "/api/workflows")["data"]]
    keys = ["title", "backend", "operation", "description", "fields", "outputNodes", "previewNodeId",
            "durationTarget", "mediaInputs", "miniCards", "runningHubProfileId", "runTarget"]

    diff: list[str] = []
    details: list[tuple[str, str]] = []
    for name in canvas_list:
        if name not in engine_list:
            continue
        quoted = urllib.parse.quote(name, safe="")
        a = canvas_get(f"/api/workflows/{quoted}")["config"]
        b = call("GET", f"/api/workflows/{quoted}")["config"]
        for key in keys:
            if json.dumps(a.get(key), sort_keys=True, ensure_ascii=False) != json.dumps(b.get(key), sort_keys=True, ensure_ascii=False):
                diff.append(name)
                details.append((name, key))
                break

    return {
        "canvas_workflows": len(canvas_list),
        "engine_workflows": len(engine_list),
        "missing_in_engine": sorted(set(canvas_list) - set(engine_list)),
        "engine_only": sorted(set(engine_list) - set(canvas_list)),
        "config_mismatch": diff,
        "mismatch_keys": details,
    }


if __name__ == "__main__":
    copied = copy_workflows()
    print(f"复制工作流文件：{len(copied)} 个 → {ENGINE_WORKFLOWS}")
    pushed = push_configs()
    failed = [item for item in pushed if item[1] != "ok"]
    print(f"推送字段配置：{len(pushed) - len(failed)}/{len(pushed)} 成功")
    for name, state in failed:
        print("  失败:", name, state)
    report = verify()
    print("\n=== 一致性核对 ===")
    print(json.dumps(report, ensure_ascii=False, indent=2))
