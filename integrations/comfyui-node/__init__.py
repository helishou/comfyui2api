"""
comfyui2api 的 ComfyUI 接入点（服务型节点，不提供节点类）。

导入即生效：ComfyUI 启动时拉起 comfyui2api，关闭时把它停掉。
配置全部走环境变量，不用改这个文件：
  COMFYUI2API_HOME   引擎目录（不设则自动枚举本地盘的 无限画布/Infinite-Canvas-MCP/media2api，并兼容旧 comfyui2api 目录与 无限画布/comfyui2api，盘符漂移可自愈）
  COMFYUI2API_PORT   引擎端口（默认 8300）
  COMFYUI_PORT        ComfyUI 自己的端口（默认 8188；一般不用改，ComfyUI 会自己传）
"""

from __future__ import annotations

import importlib.util
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_SUPERVISOR = None


def _load_supervisor():
    """按文件路径显式加载：ComfyUI 不同版本加载 custom node 的方式不一致（有的不给
    submodule_search_locations），相对导入会让整个节点静默失效。"""
    spec = importlib.util.spec_from_file_location("comfyui2api_supervisor", os.path.join(_HERE, "engine_supervisor.py"))
    if spec is None or spec.loader is None:
        raise ImportError("engine_supervisor.py 缺失")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module



def _comfy_port_from_argv(default: int) -> int:
    argv = sys.argv
    for index, item in enumerate(argv):
        if item == "--port" and index + 1 < len(argv) and argv[index + 1].isdigit():
            return int(argv[index + 1])
        if item.startswith("--port=") and item.split("=", 1)[1].isdigit():
            return int(item.split("=", 1)[1])
    return default


def _boot() -> None:
    global _SUPERVISOR
    module = _load_supervisor()
    _SUPERVISOR = module.ensure_started()
    # ComfyUI 用别的端口时，用真实端口覆盖（自定义节点拿得到 argv）
    _SUPERVISOR.comfy_port = _comfy_port_from_argv(module.COMFY_PORT)
    try:
        from server import PromptServer
    except Exception:
        return
    # 新版 ComfyUI 有 on_shutdown 钩子就用它；这个 build 没有，靠 atexit 兜底
    hooks = getattr(PromptServer.instance, "on_shutdown", None)
    if isinstance(hooks, list):
        hooks.append(_SUPERVISOR.stop)


def status() -> dict:
    return _SUPERVISOR.status() if _SUPERVISOR else {"started": False}


try:
    _boot()
except Exception as error:  # 引擎挂了也不能拖垮 ComfyUI
    print(f"[comfyui2api] 启动守护失败：{error}", flush=True)


NODE_CLASS_MAPPINGS: dict = {}
NODE_DISPLAY_NAME_MAPPINGS: dict = {}
WEB_DIRECTORY = None
__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "status"]

# 调试用：python -c "import sys; sys.path…" 或直接在 ComfyUI 控制台
__version__ = "0.1.0"
