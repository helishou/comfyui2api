import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, App, Button, Card, Input, InputNumber, Select, Space, Switch, Tag, Typography } from "antd";

import { api, getToken, strataHandoffDefaults, type LocalEngineName, type LocalEngineProfile, type LocalEngineStatus } from "../api";
import { localEngineAccessIssue, type AccessIssue } from "../lib/local-engine-access";

const labels = { comfyui: "ComfyUI", tela: "Tela" } as const;
const phases = {
    disabled: { text: "未配置启动", color: "default" },
    offline: { text: "离线", color: "default" },
    starting: { text: "启动中", color: "processing" },
    online: { text: "在线", color: "success" },
    stopping: { text: "正在退出", color: "processing" },
    unreachable: { text: "暂不可达", color: "warning" },
    failed: { text: "启动失败", color: "error" },
} as const;

function EngineCard({ row, refresh }: { row: LocalEngineStatus; refresh: () => Promise<void> }) {
    const { message } = App.useApp();
    const [draft, setDraft] = useState<LocalEngineProfile | null>(null);
    const [busy, setBusy] = useState<"save" | "start" | null>(null);
    const profile = draft ?? row.profile;
    const strata = profile.strata ?? strataHandoffDefaults;
    function edit(update: Partial<LocalEngineProfile>) {
        setDraft({ ...profile, ...update });
    }
    async function save() {
        if (busy || !draft) return;
        setBusy("save");
        try {
            await api.saveLocalEngineSettings(row.driver, row.driver === "comfyui" ? { device: profile.device, vram: profile.vram ?? "auto" }
                : { device: profile.device, idleUnload: profile.idleUnload ?? null, strata });
            await refresh();
            setDraft(null);
            message.success("已保存，启动参数下次启动生效");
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
        <Card size="small" title={<Space>{labels[row.driver]}<Tag color={color}>{text}</Tag>
            {row.strataHandoff && row.strataHandoff.state !== "idle" && <Tag color={row.strataHandoff.state === "unloaded" ? "warning" : "processing"}>
                {row.strataHandoff.state === "unloaded"
                    ? `Strata 已让卡${row.strataHandoff.restoreModel ? `（${row.strataHandoff.restoreModel}）` : ""}`
                    : "Strata 恢复中"}</Tag>}
        </Space>}
            extra={<Button type="primary" onClick={() => void start()} loading={busy === "start"}
                disabled={!row.configured || ["online", "starting", "stopping", "unreachable"].includes(row.phase) || Boolean(draft || busy)}>启动 {labels[row.driver]}</Button>}>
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
                {row.driver === "tela" && <>
                    <Space size={6} title="启动或提交 Tela 任务前卸载本地 Strata 模型，为视频引擎让出内存；任务结束且空闲内存足够后自动恢复。期间本地聊天不可用，可切换云端模型。">
                        <Switch checked={strata.enabled} disabled={Boolean(busy)} onChange={(enabled) => edit({ strata: { ...strata, enabled } })} />
                        <Typography.Text>Strata 让卡</Typography.Text>
                    </Space>
                    <Space size={4} title="空闲内存达到该值才恢复 Strata，需覆盖 Strata 载入峰值与看门狗余量">
                        <label htmlFor="strata-min-ram">恢复空闲内存</label>
                        <InputNumber id="strata-min-ram" min={1} max={512} precision={0} value={strata.minFreeRamGb}
                            disabled={Boolean(busy)} onChange={(minFreeRamGb) => edit({ strata: { ...strata, minFreeRamGb: minFreeRamGb ?? strataHandoffDefaults.minFreeRamGb } })} />
                        <Typography.Text type="secondary">GB</Typography.Text>
                    </Space>
                    <Space size={4}>
                        <label htmlFor="strata-router">Router 地址</label>
                        <Input id="strata-router" value={strata.routerUrl} style={{ width: 180 }} disabled={Boolean(busy)}
                            onChange={(event) => edit({ strata: { ...strata, routerUrl: event.target.value } })} />
                    </Space>
                </>}
                <Button onClick={() => void save()} loading={busy === "save"} disabled={!draft || Boolean(busy)}>保存设置</Button>
            </Space>
            {(row.reason || row.error || row.notice) && <Alert showIcon style={{ marginTop: 10 }} type={row.error ? "error" : "info"} message={row.error || row.reason || row.notice} />}
            {row.url && <Typography.Text type="secondary" style={{ display: "block", marginTop: 8 }}>{row.url}</Typography.Text>}
        </Card>
    );
}

const drivers: LocalEngineName[] = ["comfyui", "tela"];
const accessMessages: Record<AccessIssue, string> = {
    "server-token": "请通过 127.0.0.1 直连本机控制台。远程访问需要部署者配置服务端令牌。",
    "browser-token": "服务端已启用鉴权。请在接口设置中填入该服务使用的控制台令牌，然后保存并重连。",
    "wrong-token": "浏览器保存的令牌未通过验证。请核对当前服务地址和令牌，再保存并重连。",
    unavailable: "读取启动状态失败。请检查 comfyui2api 服务及代理是否可达，再刷新状态。",
};

function SetupGuide({ driver }: { driver: LocalEngineName }) {
    return <details>
        <summary>{labels[driver]} 服务端配置说明</summary>
        {driver === "comfyui" ? <p>COMFYUI2API_LAUNCH_COMFYUI_EXE 填已安装的 Python 可执行文件绝对路径；COMFYUI2API_LAUNCH_COMFYUI_ROOT 填直接包含 main.py 的目录。选择同机回环 HTTP 实例地址。</p>
            : <p>COMFYUI2API_LAUNCH_TELA_EXE 填已安装的 Tela 可执行文件绝对路径；默认地址为 http://127.0.0.1:8765；若使用其他端口，在 COMFYUI2API_TELA_URL 填实际的同机 HTTP 地址。</p>}
        <p>Windows 只支持直接启动 .exe。用户环境变量改动不会回写已打开的终端：请退出旧启动器，从开始菜单新开 PowerShell，按原方式重启。若由画布 dev:local 托管，还需重启其父启动器。</p>
    </details>;
}

type View = { rows: LocalEngineStatus[]; issue?: AccessIssue; pending?: boolean };
export function LocalEngineControls({ onOpenTokenSettings }: { onOpenTokenSettings: () => void }) {
    const [view, setView] = useState<View>({ rows: [], pending: true });
    const sequence = useRef(0);
    const refresh = useCallback(async () => {
        const ticket = ++sequence.current;
        const sentToken = Boolean(getToken());
        try {
            const { data } = await api.localEngines();
            if (ticket === sequence.current) setView({ rows: data });
        } catch (cause) {
            if (ticket === sequence.current) setView({ rows: [], issue: localEngineAccessIssue(cause, sentToken) });
        }
    }, []);
    const starting = view.rows.some(row => row.phase === "starting" || row.phase === "stopping");
    useEffect(() => { void refresh(); return () => { sequence.current++; }; }, [refresh]);
    useEffect(() => {
        if (!starting) return;
        const id = setInterval(() => void refresh(), 2500);
        return () => clearInterval(id);
    }, [refresh, starting]);
    const locked = view.issue === "server-token" || view.issue === "browser-token" || view.issue === "wrong-token";
    return (
        <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Space><Typography.Title level={5} style={{ margin: 0 }}>本机引擎启动</Typography.Title><Button size="small" onClick={() => void refresh()}>刷新状态</Button></Space>
            <Typography.Text type="secondary">启动 comfyui2api 所在主机上的已安装引擎。保存参数不会重启运行中的引擎；只有通过引擎健康检查才会显示在线。</Typography.Text>
            {view.issue && <Alert type="warning" showIcon message={accessMessages[view.issue]}
                action={(view.issue === "browser-token" || view.issue === "wrong-token") && <Button size="small" onClick={onOpenTokenSettings}>打开接口设置</Button>} />}
            {drivers.map(driver => {
                const row = view.rows.find(item => item.driver === driver);
                return <div key={driver}>
                    {row ? <EngineCard row={row} refresh={refresh} /> : <Card size="small" title={<Space>{labels[driver]}<Tag>{view.pending ? "检查中" : locked ? "启动已锁定" : "状态未知"}</Tag></Space>}
                        extra={<Button type="primary" disabled>启动 {labels[driver]}</Button>}>
                        <Typography.Text type="secondary">尚未取得运行状态</Typography.Text>
                    </Card>}
                    <SetupGuide driver={driver} />
                </div>;
            })}
        </Space>
    );
}
