#!/usr/bin/env python3
"""把画布 ai.config 里的模型表同步进引擎（画布为准）。

- `kind=comfyui` 渠道 → 工作流模型（driver=comfyui，带 workflows / routing / params）
- 其它带 baseUrl 的渠道（api / local / hermes，都是 OpenAI 兼容）→ driver=openai，
  把 baseUrl / apiKey / apiFormat 记进模型，调用时由引擎原样转发。

用法：
    python scripts/sync-canvas-models.py                 # 全部渠道（工作流 + OpenAI 上游）
    python scripts/sync-canvas-models.py --channel local-comfyui
    python scripts/sync-canvas-models.py --dry-run       # 只打印会做什么，不发请求
    python scripts/sync-canvas-models.py --keep-manual   # 不删画布里已不存在的同步/播种模型

为什么方向是「画布 → 引擎」：画布的 ai.config 是用户手工维护的那份真表（别名、多工作流、
场景路由、`__unsupported__` 哨兵）；引擎按工作流播种出来的默认模型只是占位，两边不一致时
用户看到的列表就对不上。同步后引擎精确复现画布这 16 条，没被引用的工作流仍可按文件名直调。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

CANVAS_BACKEND_JSON = Path.home() / ".infinite-canvas" / "backend.json"
DEFAULT_ENGINE = "http://127.0.0.1:8300"
SCENARIOS = ("text", "single", "multi")


def http_json(url: str, token: str | None = None, body: dict | None = None, method: str = "GET") -> dict:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header("accept", "application/json")
    if body is not None:
        request.add_header("content-type", "application/json")
    if token:
        request.add_header("authorization", f"Bearer {token}")
    with urllib.request.urlopen(request, timeout=60) as response:
        raw = response.read()
    return json.loads(raw.decode("utf-8")) if raw else {}


def canvas_target() -> tuple[str, str]:
    if not CANVAS_BACKEND_JSON.exists():
        raise SystemExit(f"找不到 {CANVAS_BACKEND_JSON}，画布后端没启动过？")
    info = json.loads(CANVAS_BACKEND_JSON.read_text(encoding="utf-8"))
    return info.get("url") or f"http://127.0.0.1:{info.get('port', 17370)}", info.get("token", "")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--engine", default=os.environ.get("MEDIA_ENGINE_URL", DEFAULT_ENGINE))
    parser.add_argument("--engine-token", default=os.environ.get("MEDIA_ENGINE_TOKEN", ""))
    parser.add_argument("--canvas", default=None, help="画布后端地址，默认读 ~/.infinite-canvas/backend.json")
    parser.add_argument("--channel", action="append", help="只同步指定渠道 id（可重复），默认所有 kind=comfyui")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--keep-manual", action="store_true", help="保留画布里已不存在的引擎侧模型")
    args = parser.parse_args()

    canvas_url, canvas_token = canvas_target()
    if args.canvas:
        canvas_url = args.canvas

    config = http_json(f"{canvas_url.rstrip('/')}/settings/ai-config", canvas_token)
    config = config.get("config", config)
    channels = config.get("channels", [])

    targets = [channel for channel in channels if args.channel is None or channel.get("id") in args.channel]
    workflow_channels = [channel for channel in targets if channel.get("kind") == "comfyui"]
    # kind=hermes 是画布导演 agent 的通道（baseUrl 常指向 api.openai.com 但模型 id 是网关虚拟名），
    # 不是媒体模型来源，转发过去只会 404，跳过。
    upstream_channels = [
        channel
        for channel in targets
        if channel.get("kind") not in ("comfyui", "hermes") and channel.get("baseUrl") and (channel.get("models") or [])
    ]
    if not workflow_channels and not upstream_channels:
        raise SystemExit("没有可同步的渠道（既没有 kind=comfyui，也没有带 baseUrl 的 api/local/hermes 渠道）")

    models = []
    seen: dict[str, str] = {}
    used_names: set[str] = set()

    def unique_name(raw: str, channel_id: str) -> str:
        name = raw
        if name in used_names:
            name = f"{raw}@{channel_id}"
        used_names.add(name)
        return name

    # 1) 工作流模型
    for channel in workflow_channels:
        for model in channel.get("models") or []:
            workflows = [str(item) for item in (model.get("workflows") or []) if item]
            if not workflows:
                continue
            name = unique_name(model["name"], channel["id"])
            seen[name] = channel["id"]
            models.append(
                {
                    "name": name,
                    "capability": model.get("capability"),
                    "driver": "comfyui",
                    "workflows": workflows,
                    "workflowRouting": model.get("workflowRouting") or {},
                    "workflowParams": model.get("workflowParams") or {},
                }
            )

    # 2) OpenAI 兼容上游模型（text / image / audio）
    for channel in upstream_channels:
        base_url = str(channel["baseUrl"]).rstrip("/")
        for model in channel.get("models") or []:
            if not model.get("name"):
                continue
            name = unique_name(model["name"], channel["id"])
            seen[name] = channel["id"]
            models.append(
                {
                    "name": name,
                    "capability": model.get("capability") or "text",
                    "driver": "openai",
                    "workflows": [],
                    "endpoint": {
                        "baseUrl": base_url,
                        "apiKey": channel.get("apiKey") or "",
                        "apiFormat": channel.get("apiFormat") or "openai",
                        "upstreamModel": model["name"],
                    },
                }
            )

    names = [model["name"] for model in models]
    print(f"画布渠道: 工作流 {', '.join(c['id'] for c in workflow_channels) or '-'}")
    print(f"         上游 {', '.join(c['id'] for c in upstream_channels) or '-'}")
    print(f"待同步模型: {len(models)} 条（工作流 {sum(1 for m in models if m['driver'] == 'comfyui')} / 上游 {sum(1 for m in models if m['driver'] == 'openai')}）")
    for model in models:
        if model["driver"] == "openai":
            print(f"  - {model['name']:<40} {model.get('capability') or '?':<6} OpenAI → {model['endpoint']['baseUrl']}")
            continue
        routing = model["workflowRouting"]
        marks = "".join("·" if routing.get(scenario) == "__unsupported__" else "✓" for scenario in SCENARIOS)
        print(f"  - {model['name']:<40} {model.get('capability') or '?':<6} 工作流×{len(model['workflows'])} 场景[{marks}]")

    if args.dry_run:
        print("\n--dry-run：没有写引擎")
        return 0

    result = http_json(
        f"{args.engine.rstrip('/')}/api/models/sync",
        args.engine_token or None,
        {
            "channel": (workflow_channels[0]["id"] if workflow_channels else upstream_channels[0]["id"]),
            "models": models,
            "prune": not args.keep_manual,
        },
        method="POST",
    )
    print("\n引擎返回：")
    for key in ("created", "updated", "removed", "unchanged"):
        value = result.get(key) or []
        print(f"  {key:<10} {len(value)}" + (f"  {', '.join(value[:6])}{' …' if len(value) > 6 else ''}" if value else ""))
    if result.get("missingWorkflows"):
        print(f"  ⚠ 引擎里缺这些工作流: {', '.join(result['missingWorkflows'])}")

    # 对账：引擎的模型表 vs 画布这张表，逐条比 name / capability / routing
    engine_models = http_json(f"{args.engine.rstrip('/')}/api/models", args.engine_token or None)["data"]
    by_name = {model["name"]: model for model in engine_models}
    problems = []
    for model in models:
        live = by_name.get(model["name"])
        if not live:
            problems.append(f"引擎缺模型 {model['name']}")
            continue
        if live.get("capability_resolved") != (model.get("capability") or live.get("capability_resolved")):
            problems.append(f"{model['name']}: 能力 {live.get('capability_resolved')} != 画布 {model.get('capability')}")
        if model["driver"] == "openai":
            got_base = (live.get("endpoint") or {}).get("baseUrl")
            if got_base != model["endpoint"]["baseUrl"]:
                problems.append(f"{model['name']}: 上游 {got_base} != 画布 {model['endpoint']['baseUrl']}")
            if live.get("driver") != "openai":
                problems.append(f"{model['name']}: 驱动 {live.get('driver')} != openai")
            continue
        routing = live.get("routing_resolved") or {}
        for scenario in SCENARIOS:
            want = (model["workflowRouting"] or {}).get(scenario)
            got = routing.get(scenario)
            if want and want != got:
                problems.append(f"{model['name']}: {scenario} 路由 {got} != 画布 {want}")
    extra = sorted(set(by_name) - set(names))
    if extra:
        problems.append(f"引擎多出 {len(extra)} 条未被画布引用的模型: {', '.join(extra[:5])}")

    print(f"\n对账：画布 {len(names)} 条 / 引擎 {len(engine_models)} 条")
    if problems:
        for problem in problems[:20]:
            print(f"  ✖ {problem}")
        return 1
    print("  ✓ 名称、能力、场景路由逐条一致")
    return 0


if __name__ == "__main__":
    sys.exit(main())
