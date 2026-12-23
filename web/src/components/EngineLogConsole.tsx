import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, App, Button, Drawer, Empty, Input, Space, Switch, Typography } from "antd";
import { api, type LocalEngineLogTail, type LocalEngineName } from "../api";
import "./engine-log-console.css";

const names = { comfyui: "ComfyUI", tela: "Tela" };
const bad = /\b(?:error|fatal|exception|traceback|failed|failure|panic|oom)\b|错误|失败|异常/i;

export function EngineLogConsole({ driver, onClose }: { driver: LocalEngineName; onClose: () => void }) {
    const { message } = App.useApp();
    const [tail, setTail] = useState<LocalEngineLogTail>(), [error, setError] = useState("");
    const [search, setSearch] = useState(""), [errors, setErrors] = useState(false), [follow, setFollow] = useState(true);
    const [opening, setOpening] = useState(false);
    const viewport = useRef<HTMLDivElement>(null);
    useEffect(() => {
        let revision = "", stopped = false, timer: ReturnType<typeof setTimeout>;
        const controller = new AbortController();
        const read = async () => {
            let retry = 1500;
            try {
                const data = await api.localEngineLog(driver, revision, controller.signal);
                if (stopped) return;
                if (typeof data?.revision !== "string" || (!data.unchanged && !Array.isArray(data.lines))) throw Error("服务端未提供引擎日志，请检查网关版本");
                revision = data.revision;
                setTail(old => data.unchanged ? { ...old, ...data } : data);
                setError("");
            } catch (e) {
                if (!stopped) setError((e as Error).message);
                retry = 3000;
            } finally { if (!stopped) timer = setTimeout(read, retry); }
        };
        void read();
        return () => { stopped = true; clearTimeout(timer); controller.abort(); };
    }, [driver]);
    const lines = useMemo(() => (tail?.lines ?? []).filter(s => (!errors || bad.test(s)) && s.toLowerCase().includes(search.trim().toLowerCase())), [tail?.lines, search, errors]);
    useEffect(() => {
        if (follow && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
    }, [follow, lines]);
    const download = () => {
        const file = URL.createObjectURL(new Blob([lines.join("\n") + "\n"], { type: "text/plain;charset=utf-8" }));
        const a = document.createElement("a"); a.href = file; a.download = driver + "-output.log"; a.click(); setTimeout(() => URL.revokeObjectURL(file), 1000);
    };
    return <Drawer open onClose={onClose} placement="right" size="min(820px, 100vw)" title={names[driver] + " · 运行日志"}>
        <div className="engine-log-console">
            <Typography.Text type="secondary">{tail?.managed ? "正在捕获受管进程输出" : "最近一次网关启动的输出"}{tail?.modifiedAt ? " · 文件更新于 " + new Date(tail.modifiedAt).toLocaleTimeString() : ""}</Typography.Text>
            {error && <Alert type="warning" showIcon title="日志连接中断，正在重连" description={error} />}
            <Space wrap><Input allowClear aria-label="搜索日志" placeholder="搜索日志" value={search} onChange={e => setSearch(e.target.value)} />
                <Button aria-pressed={errors} type={errors ? "primary" : "default"} onClick={() => setErrors(!errors)}>仅看错误</Button>
                <label><Switch size="small" checked={follow} onChange={setFollow} /> 跟随滚动</label>
            </Space>
            <div className="engine-log-lines" role="region" tabIndex={0} aria-label="引擎输出" ref={viewport}>
                {lines.length ? lines.map((s, i) => <div className={bad.test(s) ? "engine-log-error" : undefined} key={i}>{s || " "}</div>) :
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={!tail ? "读取中…" : !tail.available ? "还没有网关捕获的日志" : tail.lines?.length ? "没有匹配的行" : "等待引擎输出完整日志行"} />}
            </div>
            <Typography.Text type="secondary">{tail?.clipped ? "仅显示最近的输出 · " : ""}{lines.length} 行，标准输出与错误输出合并显示。{!tail?.managed && "外部启动的引擎请查看原终端；下次从网关启动即可捕获。"}{tail?.incomplete && "末行写完后显示。"}</Typography.Text>
            <Space wrap>
                <Button disabled={!lines.length} onClick={async() => { try { await navigator.clipboard.writeText(lines.join("\n")); message.success("已复制"); } catch { message.warning("无法复制，可下载日志"); } }}>复制显示内容</Button>
                <Button disabled={!lines.length} onClick={download}>下载日志</Button>
                {tail?.terminal && <Button loading={opening} onClick={async() => {
                    if(opening) return; setOpening(true); try { await api.openEngineTerminal(driver); message.success("已请求在网关电脑打开终端"); }
                    catch(e) { message.error((e as Error).message); } finally { setOpening(false); }
                }}>打开本机终端</Button>}
            </Space>
        </div>
    </Drawer>;
}
