"""
comfyui2api 随 ComfyUI 启停的守护模块。

为什么挂在自定义节点里：ComfyUI 没有"启动钩子"，但自定义节点在 import 时会执行，
PromptServer 又有 on_shutdown 钩子——用这两点就能做到"ComfyUI 起来引擎跟着起、
ComfyUI 关掉引擎跟着停"，用户不用记两个启动脚本。

设计约束：
- 引擎已经在监听（比如手动起的）就只接管健康检查，不重复拉起；
- 只有本进程拉起的实例才会被停掉，不误杀别人的；
- 崩溃自愈：子进程非正常退出后按退避重启，连挂 5 次就放弃并写日志。
"""
from __future__ import annotations

import atexit
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

DEFAULT_ENGINE_HOME = os.environ.get("COMFYUI2API_HOME") or os.environ.get("MEDIA_ENGINE_HOME") or r"E:\无限画布\comfyui2api"
DEFAULT_PORT = int(os.environ.get("COMFYUI2API_PORT") or os.environ.get("MEDIA_ENGINE_PORT") or "8300")
COMFY_PORT = int(os.environ.get("COMFYUI_PORT", "8188"))
MAX_RESTARTS = 5


def _log_path() -> str:
    try:
        import folder_paths  # ComfyUI 提供，能拿到用户目录

        base = folder_paths.get_user_directory()
        os.makedirs(base, exist_ok=True)
        return os.path.join(base, "comfyui2api.log")
    except Exception:
        return os.path.join(os.path.dirname(os.path.abspath(__file__)), "comfyui2api.log")


def _log(message: str) -> None:
    line = f"[comfyui2api] {time.strftime('%Y-%m-%d %H:%M:%S')} {message}"
    print(line, flush=True)
    try:
        with open(_log_path(), "a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass


def _port_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.6)
        return probe.connect_ex(("127.0.0.1", port)) == 0


def _healthy(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as response:
            return response.status == 200 and json.loads(response.read().decode("utf-8")).get("ok") is True
    except (urllib.error.URLError, ValueError, OSError):
        return False


class EngineSupervisor:
    def __init__(self, engine_home: str, port: int, comfy_port: int) -> None:
        self.engine_home = engine_home
        self.port = port
        self.comfy_port = comfy_port
        self.process: subprocess.Popen[bytes] | None = None
        self.owned = False
        self.restarts = 0
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    # ---- 生命周期 ----------------------------------------------------------
    def start(self) -> None:
        if _healthy(self.port):
            _log(f"检测到 {self.port} 上已有引擎在跑，交给它负责健康检查（不重复拉起）")
            self.owned = False
        else:
            if _port_open(self.port):
                _log(f"端口 {self.port} 被别的进程占着但不是引擎，跳过自启")
                return
            self._spawn()
        self._thread = threading.Thread(target=self._watch, name="comfyui2api-watch", daemon=True)
        self._thread.start()

    def _spawn(self) -> None:
        entry = os.path.join(self.engine_home, "dist", "cli", "serve.js")
        if not os.path.exists(entry):
            _log(f"找不到引擎入口 {entry}，先在该目录跑 npm run build")
            return
        node = os.environ.get("COMFYUI2API_NODE") or os.environ.get("MEDIA_ENGINE_NODE") or "node"
        command = [
            node,
            entry,
            "serve",
            "--port",
            str(self.port),
            "--comfy",
            f"http://127.0.0.1:{self.comfy_port}",
        ]
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        log_file = open(_log_path().replace(".log", "-stdout.log"), "ab")
        self.process = subprocess.Popen(
            command,
            cwd=self.engine_home,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            creationflags=creationflags,
        )
        self.owned = True
        _log(f"已拉起引擎 pid={self.process.pid} port={self.port}（日志：{_log_path().replace('.log', '-stdout.log')}）")

    def _watch(self) -> None:
        """子进程意外退出就重启；本进程主动 stop 时退出循环。"""
        while not self._stop.wait(10):
            if not self.owned or self.process is None:
                continue
            if self.process.poll() is None:
                continue
            code = self.process.returncode
            if self.restarts >= MAX_RESTARTS:
                _log(f"引擎已连续退出 {self.restarts} 次（最后一次 code={code}），不再自动重启")
                self.owned = False
                continue
            self.restarts += 1
            _log(f"引擎退出 code={code}，第 {self.restarts} 次重启")
            self._spawn()

    def stop(self) -> None:
        self._stop.set()
        if not self.owned or self.process is None or self.process.poll() is not None:
            return
        _log(f"ComfyUI 关闭，停止引擎 pid={self.process.pid}")
        try:
            self.process.terminate()
            self.process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.process.kill()
        except OSError:
            pass

    def status(self) -> dict:
        return {
            "port": self.port,
            "owned": self.owned,
            "pid": self.process.pid if self.process and self.process.poll() is None else None,
            "healthy": _healthy(self.port),
            "restarts": self.restarts,
            "engine_home": self.engine_home,
            "log": _log_path(),
        }


_SUPERVISOR: EngineSupervisor | None = None


def ensure_started() -> EngineSupervisor:
    """幂等：ComfyUI 重载节点时不会拉起第二个引擎。"""
    global _SUPERVISOR
    if _SUPERVISOR is None:
        _SUPERVISOR = EngineSupervisor(DEFAULT_ENGINE_HOME, DEFAULT_PORT, COMFY_PORT)
        _SUPERVISOR.start()
        atexit.register(_SUPERVISOR.stop)
    return _SUPERVISOR


def status() -> dict:
    return _SUPERVISOR.status() if _SUPERVISOR else {"started": False}


if __name__ == "__main__":
    # 手动验证用：python engine_supervisor.py status|start|stop
    action = sys.argv[1] if len(sys.argv) > 1 else "status"
    if action == "start":
        ensure_started()
        time.sleep(3)
        print(json.dumps(status(), ensure_ascii=False))
    elif action == "stop":
        if _SUPERVISOR:
            _SUPERVISOR.stop()
    else:
        print(json.dumps(status(), ensure_ascii=False))
