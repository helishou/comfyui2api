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

ENGINE_ENTRY_REL = os.path.join("dist", "cli", "serve.js")
# 引擎目录相对盘根的已知后缀：新结构是 Infinite-Canvas-MCP 子模块，旧版直接在“无限画布”下。
ENGINE_DIR_SUFFIXES = (
    os.path.join("无限画布", "Infinite-Canvas-MCP", "media2api"),
    os.path.join("无限画布", "Infinite-Canvas-MCP", "comfyui2api"),
    os.path.join("无限画布", "comfyui2api"),
)


def _fixed_drives() -> list[str]:
    """本机固定/可移动盘根（如 F:\\）；跳过网络盘与光驱，避免扫 cifs/空光驱时长时间卡顿。"""
    drives: list[str] = []
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32
        kernel32.GetLogicalDrives.restype = ctypes.c_uint32
        kernel32.GetDriveTypeW.argtypes = [ctypes.c_wchar_p]
        kernel32.GetDriveTypeW.restype = ctypes.c_uint32
        mask = kernel32.GetLogicalDrives()
        for i in range(26):
            if not (mask & (1 << i)):
                continue
            root = f"{chr(ord('A') + i)}:\\"
            # DRIVE_REMOVABLE=2, DRIVE_FIXED=3；网络盘(4)/光驱(5)/内存盘(6)/未知(0)不扫。
            if kernel32.GetDriveTypeW(root) in (2, 3):
                drives.append(root)
    except Exception:
        for letter in "CDEFGH":
            root = f"{letter}:\\"
            if os.path.isdir(root):
                drives.append(root)
    return drives


def _is_engine_home(path: str) -> bool:
    return bool(path) and os.path.isfile(os.path.join(path, ENGINE_ENTRY_REL))


def resolve_engine_home() -> tuple[str | None, str]:
    """解析引擎目录，返回 (目录或 None, 来源)。

    优先级：COMFYUI2API_HOME / MEDIA_ENGINE_HOME 显式覆盖（即使暂不存在也尊重，不偷偷改扫别的盘）
    → 枚举所有本地盘 × 已知目录后缀自动探测（盘符漂移 E:/F:/G: 均可自愈，兼容新旧目录层级），
    多份命中时取 dist/cli/serve.js 最新构建的一个 → 都没有返回 (None, "not-found")，由 _spawn 给可操作日志。
    """
    for var in ("COMFYUI2API_HOME", "MEDIA_ENGINE_HOME"):
        explicit = os.environ.get(var)
        if explicit:
            return explicit, f"env:{var}"
    candidates: list[tuple[float, str]] = []
    seen: set[str] = set()
    for drive in _fixed_drives():
        for suffix in ENGINE_DIR_SUFFIXES:
            home = os.path.join(drive, suffix)
            key = os.path.normcase(os.path.normpath(home))
            if key in seen:
                continue
            seen.add(key)
            if _is_engine_home(home):
                try:
                    mtime = os.path.getmtime(os.path.join(home, ENGINE_ENTRY_REL))
                except OSError:
                    mtime = 0.0
                candidates.append((mtime, home))
    if candidates:
        candidates.sort(key=lambda item: item[0], reverse=True)
        return candidates[0][1], "auto-scan"
    return None, "not-found"


DEFAULT_ENGINE_HOME, ENGINE_HOME_SOURCE = resolve_engine_home()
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
        self.fast_fails = 0
        self._spawned_at = 0.0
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
        # 别和别的拉起方抢：8300 可能已经被健康实例占着，或者另一个实例正在启动
        # （引擎冷启动要几十秒，这期间 /health 还不通、端口却已经 bind）。
        # 抢输了就是 EADDRINUSE 秒退，再被 _watch 重拉，一次故障刷出五条重启日志。
        if _healthy(self.port):
            _log(f"端口 {self.port} 上已有健康引擎，放弃本次拉起")
            self.owned = False
            return
        if _port_open(self.port):
            _log(f"端口 {self.port} 已被占用（另一实例可能正在启动），放弃本次拉起")
            return
        if not self.engine_home:
            _log(
                "未能自动定位引擎目录：已枚举本地固定/可移动盘的 无限画布/Infinite-Canvas-MCP/media2api、"
                "无限画布/Infinite-Canvas-MCP/comfyui2api 与 无限画布/comfyui2api，均未找到 dist/cli/serve.js。"
                "请设置环境变量 COMFYUI2API_HOME 指向 media2api 引擎目录后重启 ComfyUI；若目录在但 dist 缺失，再在该目录执行 npm run build。"
            )
            return
        entry = os.path.join(self.engine_home, "dist", "cli", "serve.js")
        if not os.path.exists(entry):
            drive = os.path.splitdrive(self.engine_home)[0]
            drive_missing = bool(drive) and not os.path.isdir(drive + os.sep)
            reason = "所在盘未挂载或目录被移动/改名（盘符漂移）" if drive_missing else "目录存在但缺少构建产物 dist/cli/serve.js"
            _log(
                f"找不到引擎入口 {entry}：{reason}。盘符或目录变化请设 COMFYUI2API_HOME 指向实际 media2api 引擎目录；"
                f"若只是尚未构建，在该目录执行 npm run build。"
            )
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
        self._spawned_at = time.time()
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
            # 重启前先复检：退出原因很可能是端口已被别人抢走。
            # 不复检就会照着 EADDRINUSE 连撞 MAX_RESTARTS 次，日志里全是无意义的重启。
            if _healthy(self.port):
                _log(f"引擎退出 code={code}，但 {self.port} 上已有健康引擎（别的拉起方），让位不再重启")
                self.owned = False
                self.restarts = 0
                continue
            if _port_open(self.port):
                _log(f"引擎退出 code={code}，端口 {self.port} 已被占用（疑似端口冲突），停止自愈")
                self.owned = False
                continue
            # 拉起十几秒就退，基本是端口冲突或启动期报错；连挂两次就停手，
            # 别把 MAX_RESTARTS 全耗在同一种必然失败的尝试上。
            lifetime = time.time() - self._spawned_at if self._spawned_at else 0
            self.fast_fails = self.fast_fails + 1 if lifetime < 20 else 0
            if self.fast_fails >= 2:
                _log(f"引擎拉起后 {lifetime:.0f}s 即退出（code={code}），连续 {self.fast_fails} 次，停止自动重启；多半是端口被占或启动失败，请查 {_log_path().replace('.log', '-stdout.log')}")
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
