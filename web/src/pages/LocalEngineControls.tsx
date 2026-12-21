import { useCallback, useEffect, useState } from "react";
import { Alert, App, Button, Card, InputNumber, Select, Space, Tag, Typography } from "antd";

import { api, type LocalEngineProfile, type LocalEngineStatus } from "../api";

const labels = { comfyui: "ComfyUI", tela: "Tela" } as const;
const phases = {
    disabled: { text: "未配置启动", color: "default" },
    offline: { text: "离线", color: "default" },
    starting: { text: "启动中", color: "processing" },
    online: { text: "在线", color: "success" },
    failed: { text: "启动失败", color: "error" },
} as const;

function EngineCard({ row, refresh }: { row: LocalEngineStatus; refresh: () => Promise<void> }) {
    const { message } = App.useApp();
    const [draft, setDraft] = useState<LocalEngineProfile | null>(null);
    const [busy, setBusy] = useState<"save" | "start" | null>(null);
    const profile = draft ?? row.profile;
    function edit(update: Partial<LocalEngineProfile>) {
        setDraft({ ...profile, ...update });
    }
    async function save() {
        if (busy || !draft) return;
        setBusy("save");
        try {
            await api.saveLocalEngineSettings(row.driver, row.driver === "comfyui" ? { device: profile.device, vram: profile.vram ?? "auto" }
                : { device: profile.device, idleUnload: profile.idleUnload ?? null });
            await refresh();
            setDraft(null);
            message.success("已保存，下次启动生效");
        } catch (error) { message.error((error as Error).message); }
        finally { setBusy(null); }
    }
    async function start() {
        if (busy || draft) return;
        setBusy("start");
        try { await api.startLocalEngine(row.driver); }
        catch (error) { message.error((error as Error).message); }
        finally { await refresh(); setBusy(null); }
    }
    const { text, color } = phases[row.phase];
    return (
        <Card size="small" title={<Space>{labels[row.driver]}<Tag color={color}>{text}</Tag></Space>}
            extra={<Button type="primary" onClick={() => void start()} loading={busy === "start"}
                disabled={!row.configured || row.phase === "online" || row.phase === "starting" || Boolean(draft || busy)}>启动 {labels[row.driver]}</Button>}>
            <Space wrap size={12}>
                <Space size={4}>
                    <label htmlFor={row.driver + "-gpu"}>GPU 编号</label>
                    <InputNumber id={row.driver + "-gpu"} precision={0} min={0} max={255} value={profile.device}
                        placeholder="默认" disabled={Boolean(busy)} onChange={(device) => edit({ device })} />
                </Space>
                {row.driver === "comfyui" ? (
                    <Space size={4}>
                        <Typography.Text>显存模式</Typography.Text>
                        <Select aria-label="显存模式" value={profile.vram ?? "auto"} disabled={Boolean(busy)} onChange={(vram) => edit({ vram })}
                            options={[{ value: "auto", label: "自动" }, { value: "low", label: "低显存" }, { value: "high", label: "高显存" }, { value: "none", label: "极低显存" }]} />
                    </Space>
                ) : (
                    <Space size={4}>
                        <label htmlFor="tela-idle">空闲卸载秒数</label>
                        <InputNumber id="tela-idle" min={0} max={86400} precision={0} placeholder="默认" value={profile.idleUnload ?? null}
                            disabled={Boolean(busy)} onChange={(idleUnload) => edit({ idleUnload })} title="留空使用 Tela 默认值，0 表示不卸载" />
                    </Space>
                )}
                <Button onClick={() => void save()} loading={busy === "save"} disabled={!draft || Boolean(busy)}>保存启动参数</Button>
            </Space>
            {(row.reason || row.error) && <Alert showIcon style={{ marginTop: 10 }} type={row.error ? "error" : "info"} message={row.error || row.reason} />}
            {row.url && <Typography.Text type="secondary" style={{ display: "block", marginTop: 8 }}>{row.url}</Typography.Text>}
        </Card>
    );
}

export function LocalEngineControls() {
    const [rows, setRows] = useState<LocalEngineStatus[]>([]);
    const [error, setError] = useState("");
    const refresh = useCallback(async () => {
        try { setRows((await api.localEngines()).data); setError(""); }
        catch (cause) { setError((cause as Error).message); }
    }, []);
    const starting = rows.some(row => row.phase === "starting");
    useEffect(() => { void refresh(); }, [refresh]);
    useEffect(() => {
        if (!starting) return;
        const id = setInterval(() => void refresh(), 2500);
        return () => clearInterval(id);
    }, [refresh, starting]);
    return (
        <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Space><Typography.Title level={5} style={{ margin: 0 }}>本机引擎启动</Typography.Title><Button size="small" onClick={() => void refresh()}>刷新状态</Button></Space>
            <Typography.Text type="secondary">启动当前 comfyui2api 所在主机上的已安装引擎。保存参数不重启正在运行的引擎。</Typography.Text>
            {error ? <Alert type="warning" showIcon message={error} /> : rows.map(row => <EngineCard key={row.driver} row={row} refresh={refresh} />)}
        </Space>
    );
}
