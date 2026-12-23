import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, App, Badge, Button, Popover, Space, Typography } from "antd";
import { Link } from "react-router-dom";
import { api, getToken, type LocalEngineName, type LocalEngineStatus } from "../api";
import { localEngineAccessIssue } from "../lib/local-engine-access";

import { EngineLogConsole } from "./EngineLogConsole";
import { localEngineWait } from "../lib/local-engine-wait";

const names = { comfyui: "ComfyUI", tela: "Tela" };
const phases = {
    disabled: ["未配置", "default"], offline: ["离线", "default"], starting: ["启动中", "processing"],
    online: ["在线", "success"], stopping: ["正在退出", "processing"], unreachable: ["暂不可达", "warning"],
    failed: ["启动失败", "error"],
} as const;

export function LocalEngineQuickControls({ revision, onOpenTokenSettings }: { revision: number; onOpenTokenSettings: () => void }) {
    const { message, modal } = App.useApp();
    const [rows, setRows] = useState<LocalEngineStatus[]>([]);
    const [issue, setIssue] = useState<ReturnType<typeof localEngineAccessIssue>>();
    const [pending, setPending] = useState(true);
    const [open, setOpen] = useState<LocalEngineName>();
    const [consoleDriver, setConsoleDriver] = useState<LocalEngineName>();
    const [busy, setBusy] = useState<LocalEngineName>();
    const sequence = useRef(0);

    const refresh = useCallback(async () => {
        const request = ++sequence.current;
        const sentToken = Boolean(getToken());
        try {
            const { data } = await api.localEngines();
            if (request !== sequence.current) return;
            setRows(data); setIssue(undefined);
        } catch (error) {
            if (request !== sequence.current) return;
            setRows([]); setIssue(localEngineAccessIssue(error, sentToken));
        } finally {
            if (request === sequence.current) setPending(false);
        }
    }, []);
    useEffect(() => {
        setRows([]); setIssue(undefined); setPending(true);
        void refresh();
        return () => { sequence.current++; };
    }, [refresh, revision]);
    const transitioning = rows.some(row => row.phase === "starting" || row.phase === "stopping" || Boolean(localEngineWait(row)));
    useEffect(() => {
        const updateVisible = () => { if (!document.hidden) void refresh(); };
        const timer = setInterval(updateVisible, open || transitioning ? 2500 : 10_000);
        document.addEventListener("visibilitychange", updateVisible);
        return () => {
            clearInterval(timer);
            document.removeEventListener("visibilitychange", updateVisible);
        };
    }, [open, refresh, transitioning]);

    async function change(driver: LocalEngineName) {
        setBusy(driver);
        try {
            await api.startLocalEngine(driver);
        } catch (error) { message.error((error as Error).message); }
        finally { await refresh(); setBusy(undefined); }
    }

    return <div className="engine-quick-controls" aria-label="本机引擎">
        {(["comfyui", "tela"] as const).map(driver => {
            const row = rows.find(item => item.driver === driver);
            const wait = localEngineWait(row);
            const locked = issue && issue !== "unavailable";
            const [label, badge] = row ? phases[row.phase] : [pending ? "检查中" : locked ? "已锁定" : "状态未知", "default"] as const;
            const running = row && (["starting", "online", "stopping"].includes(row.phase) || row.phase === "unreachable" && (row.managed || row.manualStopAvailable));
            const stopLabel = row?.phase === "starting" ? "取消启动" : "关闭";
            const description = row?.error ?? (row?.manualStopAvailable ? undefined : row?.stopReason ?? row?.reason ?? row?.notice);
            const confirmStop = async () => {
                if (!row?.manualStopAvailable || busy) return;
                setBusy(driver);
                try {
                    const preview=await api.previewManualStop(driver);
                    modal.confirm({
                        title: stopLabel + " " + names[driver] + "？",
                        content: (preview.managed ? "" : "这是单独启动的本机引擎。") +
                            "关闭会中断该实例正在生成和排队的任务，不会自动重试。其他引擎不受影响。",
                        okText: stopLabel, cancelText: "返回", okButtonProps: {danger:true},
                        onOk: async () => {
                            setBusy(driver);
                            try {
                                const result=await api.confirmManualStop(driver,preview.confirmationId);
                                message.success(names[driver]+" 已关闭"+(result.interruptedJobs ? "，已结束 "+result.interruptedJobs+" 个网关任务" : ""));
                            } catch(error) { message.error((error as Error).message); }
                            finally { await refresh(); setBusy(undefined); }
                        },
                    });
                } catch(error) { message.error((error as Error).message); await refresh(); }
                finally {setBusy(undefined);}
            };
            return <Popover key={driver} trigger="click" placement="bottomRight" title={names[driver]}
                open={open === driver} onOpenChange={show => { setOpen(current => show ? driver : current === driver ? undefined : current); if (show) void refresh(); }}
                content={<Space direction="vertical" className="engine-quick-panel" size={8}>
                    <Typography.Text><Badge status={badge} text={label} /></Typography.Text>
                    {row?.url ? <Typography.Text type="secondary" className="engine-quick-address">{row.url}</Typography.Text> : null}
                    {wait && <Alert type="info" showIcon message={wait.label} description={wait.detail} />}
                    {description ? <Alert type={row?.error ? "error" : "info"} message={description} showIcon /> : null}
                    {issue === "server-token" && <Alert type="warning" message="请通过 127.0.0.1 直连本机控制台。远程访问需要服务端令牌。" showIcon />}
                    {(issue === "browser-token" || issue === "wrong-token") &&
                        <Button size="small" onClick={() => { setOpen(undefined); onOpenTokenSettings(); }}>打开接口设置</Button>}
                    {issue === "unavailable" && <Alert type="warning" message="无法读取引擎状态" showIcon />}
                    <Space wrap>
                        {running ? <Button size="small" danger disabled={!row.manualStopAvailable || busy !== undefined} loading={busy === driver}
                            onClick={confirmStop}>{row.phase === "stopping" ? "正在退出" : stopLabel}</Button> :
                            <Button size="small" type="primary" disabled={!row?.configured || Boolean(wait) || busy !== undefined} loading={busy === driver}
                                onClick={() => void change(driver)}>启动 {names[driver]}</Button>}
                        <Button size="small" disabled={!!locked} onClick={() => {setOpen(undefined);setConsoleDriver(driver);}}>运行日志</Button>
                        <Button size="small" onClick={() => void refresh()}>刷新</Button>
                        <Link to="/instances" onClick={() => setOpen(undefined)}>实例设置</Link>
                    </Space>
                </Space>}>
                <Button size="small" aria-label={[names[driver], label, wait?.label].filter(Boolean).join(" · ")} aria-expanded={open === driver} className="engine-quick-button">
                    <Badge status={wait ? "processing" : badge} /><span>{names[driver]}{wait ? " · " + wait.label : ""}</span>
                </Button>
            </Popover>;
        })}
        {consoleDriver && <EngineLogConsole key={consoleDriver + revision} driver={consoleDriver} onClose={() => setConsoleDriver(undefined)} />}
    </div>;
}
