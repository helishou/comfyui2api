import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, App, Button, Card, Input, InputNumber, Popconfirm, Progress, Select, Space, Switch, Tag, Typography } from "antd";

import { api, getToken, customCallsDefaults, type CustomCallsProfile, type LocalEngineCallsHandoff, type LocalEngineName, type LocalEngineProfile, type LocalEngineStatus, type LocalEngineUpdate, type LocalEngineUpdateProgress } from "../api";
import { localEngineAccessIssue, type AccessIssue } from "../lib/local-engine-access";

import { localEngineWait } from "../lib/local-engine-wait";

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

type EngineAction = "save" | "start" | "stop" | "restart" | "check" | "update" | "confirm";
const updateLabels = {
    current: ["已是最新", "success"], available: ["发现更新", "processing"], unsupported: ["不支持直接更新", "default"],
    blocked: ["暂不可更新", "warning"], unknown: ["版本未确认", "warning"], updated: ["已更新", "success"],
} as const;

const displayVersion = (value: string) => /^[a-f0-9]{40}$/i.test(value) ? value.slice(0, 12) : value;

function EngineUpdateControls({ driver, busy, setBusy, refresh, initialProgress }: {
    driver: LocalEngineName; busy: EngineAction | null; setBusy: (value: EngineAction | null) => void; refresh: () => Promise<void>;
    initialProgress?: LocalEngineUpdateProgress;
}) {
    const [view, setView] = useState<{ source: "check" | "update"; result: LocalEngineUpdate }>();
    const result = view?.result;
    const [error, setError] = useState("");
    const [progress, setProgress] = useState<LocalEngineUpdateProgress | null>(initialProgress ?? null);
    const pending = useRef(false);
    useEffect(() => {
        if (busy !== "update") return;
        let alive = true;
        const poll = async () => {
            try { const next = await api.localEngineUpdateProgress(driver); if (alive && next) setProgress(next); } catch { /* 进度轮询失败不打断更新 */ }
        };
        void poll();
        const id = setInterval(() => void poll(), 800);
        return () => { alive = false; clearInterval(id); };
    }, [busy, driver]);
    const checked = view?.source === "check" && result?.status === "available" && result.canUpdate && result.currentVersion && result.latestVersion
        ? { currentVersion: result.currentVersion, latestVersion: result.latestVersion } : undefined;
    async function run(action: "check" | "update") {
        if (pending.current || busy || (action === "update" && !checked)) return;
        pending.current = true;
        setBusy(action);
        setView(undefined);
        setError("");
        try {
            const next = action === "update" && checked ? await api.applyLocalEngineUpdate(driver, checked) : await api.checkLocalEngineUpdate(driver);
            setView({ source: action, result: next });
            if (action === "update") await refresh();
        } catch (cause) {
            const detail = cause instanceof Error ? cause.message : String(cause);
            setError((action === "update" ? "未确认更新结果，请重新检查：" : "检查更新失败：") + detail);
        } finally {
            pending.current = false;
            setBusy(null);
        }
    }
    const liveProgress = busy === "update" || progress?.active ? progress : null;
    const bytesLabel = liveProgress?.receivedBytes !== undefined
        ? liveProgress.totalBytes !== undefined
            ? ` · 已下载 ${(liveProgress.receivedBytes / 2 ** 20).toFixed(1)} / ${(liveProgress.totalBytes / 2 ** 20).toFixed(1)} MB`
            : ` · 已下载 ${(liveProgress.receivedBytes / 2 ** 20).toFixed(1)} MB`
        : "";
    const latest = result?.currentVersion === result?.latestVersion ? undefined : result?.latestVersion;
    const releaseUrl = result?.releaseUrl?.startsWith("https://") ? result.releaseUrl : undefined;
    return <div aria-label={labels[driver] + " 版本更新"} role="group" style={{ overflowWrap: "anywhere" }}>
        <Space wrap size={[8, 4]}>
            <Button size="small" aria-label={"检查 " + labels[driver] + " 更新"} disabled={Boolean(busy)} loading={busy === "check"} onClick={() => void run("check")}>检查更新</Button>
            {(checked || busy === "update") && <Button type="primary" size="small" aria-label={"立即更新 " + labels[driver]}
                disabled={Boolean(busy)} loading={busy === "update"} onClick={() => void run("update")}>立即更新</Button>}
            <Space wrap size={[6, 2]} role="status" aria-live="polite">
                {busy === "check" ? "正在检查版本…" : busy === "update" ? "正在更新…" : null}
                {result && <>
                    <Tag color={updateLabels[result.status][1]}>{updateLabels[result.status][0]}</Tag>
                    {result.currentVersion && <Typography.Text title={result.currentVersion}>当前：{displayVersion(result.currentVersion)}</Typography.Text>}
                    {latest && <Typography.Text title={latest}>最新：{displayVersion(latest)}</Typography.Text>}
                </>}
            </Space>
        </Space>
        {liveProgress && <div role="status" aria-live="polite" style={{ marginTop: 6, maxWidth: 560 }}>
            <Progress percent={liveProgress.percent} size="small" status={liveProgress.phase === "error" ? "exception" : "active"}
                showInfo={liveProgress.percent !== undefined} />
            <Typography.Text type="secondary">{liveProgress.label}{bytesLabel}
                {liveProgress.percent !== undefined ? ` · ${liveProgress.percent.toFixed(1)}%` : ""}</Typography.Text>
            {!!liveProgress.history?.length && <div style={{ marginTop: 4 }}>
                {liveProgress.history.slice(-5).map((item, index) => <div key={index}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {new Date(item.at).toLocaleTimeString()} · {item.label}{item.percent !== undefined ? ` (${item.percent.toFixed(0)}%)` : ""}
                    </Typography.Text>
                </div>)}
            </div>}
        </div>}
        {error && <div role="alert"><Typography.Text type="danger">{error}</Typography.Text></div>}
        {result && <div aria-live="polite"><Typography.Text type="secondary">{result.message}
            {view?.source === "update" && result.status === "available" ? " 请重新检查后再更新。" : ""}
        </Typography.Text>
            {releaseUrl && <> · <a href={releaseUrl} target="_blank" rel="noopener noreferrer">查看上游版本</a></>}
        </div>}
    </div>;
}

function EngineCard({ row, refresh }: { row: LocalEngineStatus; refresh: () => Promise<void> }) {
    const { message } = App.useApp();
    const [draft, setDraft] = useState<LocalEngineProfile | null>(null);
    const [busy, setBusy] = useState<EngineAction | null>(null);
    const profile = draft ?? row.profile;
    function edit(update: Partial<LocalEngineProfile>) {
        setDraft({ ...profile, ...update });
    }
    async function save() {
        if (busy || !draft) return;
        setBusy("save");
        try {
            await api.saveLocalEngineSettings(row.driver, row.driver === "comfyui" ? { device: profile.device, vram: profile.vram ?? "auto", attention: profile.attention ?? "auto", reserveVramGb: profile.reserveVramGb ?? null }
                : { device: profile.device, idleUnload: profile.idleUnload ?? null });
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
    async function restart() {
        if (busy || draft || !row.managed || !row.instanceId) return;
        setBusy("restart");
        try {
            await api.restartLocalEngine(row.driver, row.instanceId);
            message.success(`${labels[row.driver]} 已受控重启`);
        } catch (error) { message.error((error as Error).message); }
        finally { await refresh(); setBusy(null); }
    }
    const { text, color } = phases[row.phase];
    const wait = localEngineWait(row);
    return (
        <Card size="small" title={<Space>{labels[row.driver]}<Tag color={color}>{text}</Tag>
            {wait && <Tag color="processing">{wait.label}</Tag>}
        </Space>}
            extra={<Space size={8}>
                {row.managed && row.instanceId && <Button size="small" onClick={() => void restart()} loading={busy === "restart"}
                    disabled={Boolean(wait || draft || busy) || ["starting", "stopping"].includes(row.phase)}>重启 {labels[row.driver]}</Button>}
                <Button type="primary" onClick={() => void start()} loading={busy === "start"}
                    disabled={!row.configured || Boolean(wait) || (["online", "starting", "stopping"].includes(row.phase) || row.phase === "unreachable" && row.managed) || Boolean(draft || busy)}>启动 {labels[row.driver]}</Button>
            </Space>}>
            <Space direction="vertical" size={10} style={{ width: "100%" }}>
                {wait && <Alert type="info" message={wait.detail} showIcon />}
                {row.resources && <Typography.Text type="secondary" title={`ComfyUI 采样：${new Date(row.resources.observedAt).toLocaleTimeString()}`}>
                    {[row.resources.ramFreeBytes !== undefined && row.resources.ramTotalBytes !== undefined ? `系统内存可用 ${(row.resources.ramFreeBytes / 2**30).toFixed(1)} / ${(row.resources.ramTotalBytes / 2**30).toFixed(1)} GiB` : "",
                        ...row.resources.devices.filter(d=>d.vramFreeBytes !== undefined && d.vramTotalBytes !== undefined).map(d=>`GPU ${d.index} 显存可用 ${(d.vramFreeBytes! / 2**30).toFixed(1)} / ${(d.vramTotalBytes! / 2**30).toFixed(1)} GiB`)].filter(Boolean).join(" · ") || "暂无内存指标"}
                </Typography.Text>}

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
                                options={[{ value: "auto", label: "自动（按模型与显存）" }, { value: "low", label: "低显存" }, { value: "high", label: "高显存" }, { value: "none", label: "极低显存" }]} />
                        </Space>
                    ) : (
                        <Space size={4}>
                            <label htmlFor="tela-idle">空闲卸载秒数</label>
                            <InputNumber id="tela-idle" min={0} max={86400} precision={0} placeholder="默认" value={profile.idleUnload ?? null}
                                disabled={Boolean(busy)} onChange={(idleUnload) => edit({ idleUnload })} title="留空使用 Tela 默认值，0 表示不卸载" />
                        </Space>
                    )}
                    {row.driver === "comfyui" && <>
                        <Space size={4}>
                            <Typography.Text>注意力加速</Typography.Text>
                            <Select aria-label="注意力加速" value={profile.attention ?? "auto"} disabled={Boolean(busy)} onChange={(attention) => edit({ attention })}
                                options={[{ value: "auto", label: "沿用默认/服务端配置" }, { value: "sage", label: "SageAttention" }, { value: "pytorch", label: "PyTorch SDPA" }]} />
                        </Space>
                        <Space size={4}>
                            <label htmlFor="comfyui-reserve">预留显存 GB</label>
                            <InputNumber id="comfyui-reserve" min={0} max={128} step={0.5} value={profile.reserveVramGb ?? null} placeholder="默认"
                                disabled={Boolean(busy)} onChange={reserveVramGb => edit({ reserveVramGb })} />
                        </Space>
                    </>}
                    <Button onClick={() => void save()} loading={busy === "save"} disabled={!draft || Boolean(busy)}>保存设置</Button>
                </Space>
                {row.driver === "comfyui" && <Typography.Text type="secondary">
                    {row.attentionRequested ? ("当前进程参数：" + ({ sage: "请求 SageAttention", pytorch: "请求 PyTorch SDPA", auto: "未显式指定", other: "其他注意力后端" }[row.attentionRequested])) : "当前进程注意力参数未核实"}。Sage 需要已安装兼容组件；实际加速以后端启动及采样日志为准。工作流专用 Sage 节点独立生效。
                </Typography.Text>}
                {row.modelLaunchPlan && <Typography.Text type="secondary">
                    本次托管启动模型：{row.modelLaunchPlan.model.join("、")}；{row.modelLaunchPlan.evidence === "unknown" ? "模型文件未核实，沿用既有参数" : row.modelLaunchPlan.weightBytes === undefined ? "已核对模型" : "权重 " + (row.modelLaunchPlan.weightBytes / 2**30).toFixed(1) + " GiB"}{row.modelLaunchPlan.quantization ? " · "+row.modelLaunchPlan.quantization : ""}。{row.modelLaunchPlan.actualVram === "low" ? "本次启动请求低显存模式。" : "保留实际启动档位；运行中的引擎不自动重启。"}
                </Typography.Text>}
                <EngineUpdateControls key={JSON.stringify([row.driver, row.configured, row.url, row.instanceId])}
                    driver={row.driver} busy={busy} setBusy={setBusy} refresh={refresh} initialProgress={row.updateProgress} />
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
    unavailable: "读取启动状态失败。请检查 Media2API 服务及代理是否可达，再刷新状态。",
};

function SetupGuide({ driver }: { driver: LocalEngineName }) {
    return <details>
        <summary>{labels[driver]} 服务端配置说明</summary>
        {driver === "comfyui" ? <p>COMFYUI2API_LAUNCH_COMFYUI_EXE 填已安装的 Python 可执行文件绝对路径；COMFYUI2API_LAUNCH_COMFYUI_ROOT 填直接包含 main.py 的目录。选择同机回环 HTTP 实例地址。</p>
            : <p>COMFYUI2API_LAUNCH_TELA_EXE 填已安装的 Tela 可执行文件绝对路径；默认地址为 http://127.0.0.1:8765；若使用其他端口，在 COMFYUI2API_TELA_URL 填实际的同机 HTTP 地址。</p>}
        <p>Windows 只支持直接启动 .exe。用户环境变量改动不会回写已打开的终端：请退出旧启动器，从开始菜单新开 PowerShell，按原方式重启。若由画布 dev:local 托管，还需重启其父启动器。</p>
    </details>;
}

function CustomCallsCard({ calls, handoff, refresh }: { calls: CustomCallsProfile; handoff: LocalEngineCallsHandoff; refresh: () => Promise<void> }) {
    const { message } = App.useApp();
    const [draft, setDraft] = useState<CustomCallsProfile | null>(null);
    const [busy, setBusy] = useState(false);
    const value = draft ?? calls;
    const edit = (patch: Partial<CustomCallsProfile>) => setDraft({ ...value, ...patch });
    async function save() {
        if (!draft || busy) return;
        setBusy(true);
        try { await api.saveLocalEngineCalls(value); await refresh(); setDraft(null); message.success("通用 before/after 设置已保存"); }
        catch (error) { message.error((error as Error).message); }
        finally { setBusy(false); }
    }
    async function confirmReturn() {
        if (busy || !handoff.pendingReturnId) return;
        setBusy(true);
        try { await api.confirmLocalEngineReturn(handoff.pendingReturnId); await refresh(); }
        catch (error) { message.error((error as Error).message); }
        finally { setBusy(false); }
    }
    return <Card size="small" title={<Space>通用引擎调用{handoff.state !== "idle" && <Tag color={handoff.state === "calling-after" ? "processing" : "warning"}>
        {handoff.state === "active" ? "等待本轮任务结束" : handoff.state === "after-unknown" ? (handoff.autoVerifying ? "自动核验对端中" : "after 结果待核实") : "after 执行中"}</Tag>}</Space>}>
        <Space direction="vertical" style={{ width: "100%" }} size={8}>
            <Typography.Text type="secondary">适用于 ComfyUI 和 Tela：before 在本机引擎启动或提交任务前触发；本轮任务全部结束后，after 在受管引擎退出后触发。</Typography.Text>
            <Space wrap size={12}>
                <Space size={6}>
                    <Switch checked={value.enabled} disabled={busy} onChange={(enabled) => edit({ enabled })} />
                    <Typography.Text>启用</Typography.Text>
                </Space>
                <Space size={4}>
                    <label htmlFor="calls-before">before</label>
                    <Select aria-label="before 方法" size="small" style={{ width: 74 }} value={value.before?.method ?? "POST"}
                        disabled={busy} onChange={(method) => edit({ before: { method, url: value.before?.url ?? "" } })}
                        options={[{ value: "POST", label: "POST" }, { value: "GET", label: "GET" }]} />
                    <Input id="calls-before" style={{ width: 250 }} placeholder="如 http://127.0.0.1:8080/router/unload"
                        value={value.before?.url ?? ""} disabled={busy}
                        onChange={(event) => edit({ before: { method: value.before?.method ?? "POST", url: event.target.value } })} />
                </Space>
                <Space size={4}>
                    <label htmlFor="calls-after">after</label>
                    <Select aria-label="after 方法" size="small" style={{ width: 74 }} value={value.after?.method ?? "POST"}
                        disabled={busy} onChange={(method) => edit({ after: { method, url: value.after?.url ?? "" } })}
                        options={[{ value: "POST", label: "POST" }, { value: "GET", label: "GET" }]} />
                    <Input id="calls-after" style={{ width: 250 }} placeholder="如 http://127.0.0.1:8080/router/load"
                        value={value.after?.url ?? ""} disabled={busy}
                        onChange={(event) => edit({ after: { method: value.after?.method ?? "POST", url: event.target.value } })} />
                </Space>
                <Button onClick={() => void save()} loading={busy} disabled={!draft || busy}>保存</Button>
            </Space>
            {handoff.state === "after-unknown" && <Alert showIcon type="warning"
                message={handoff.autoVerifying ? "上次 after 结果未确认，正在自动核验对端状态" : "上次 after 没有确认完成"}
                description={handoff.autoVerifying
                    ? "只读核对对端状态，取得完成证据后自动解除暂停；若无法证明完成则继续暂停，可手动核实后解除。"
                    : "先核实对端操作已结束，再解除暂停；下一次任务提交时会触发 before。"}
                action={<Popconfirm title="已核实对端操作结束？" okText="解除暂停" cancelText="返回" onConfirm={() => void confirmReturn()}>
                    <Button size="small" disabled={busy}>解除暂停</Button>
                </Popconfirm>} />}
        </Space>
    </Card>;
}

type View = { rows: LocalEngineStatus[]; calls: CustomCallsProfile; callsHandoff: LocalEngineCallsHandoff; issue?: AccessIssue; pending?: boolean };
export function LocalEngineControls({ onOpenTokenSettings }: { onOpenTokenSettings: () => void }) {
    const [view, setView] = useState<View>({ rows: [], calls: customCallsDefaults, callsHandoff: { state: "idle" }, pending: true });
    const sequence = useRef(0);
    const refresh = useCallback(async () => {
        const ticket = ++sequence.current;
        const sentToken = Boolean(getToken());
        try {
            const { data, calls, callsHandoff } = await api.localEngines();
            if (ticket === sequence.current) setView({ rows: data, calls: calls ?? customCallsDefaults, callsHandoff: callsHandoff ?? { state: "idle" } });
        } catch (cause) {
            if (ticket === sequence.current) setView({ rows: [], calls: customCallsDefaults, callsHandoff: { state: "idle" }, issue: localEngineAccessIssue(cause, sentToken) });
        }
    }, []);
    const transitioning = view.rows.some(row => row.phase === "starting" || row.phase === "stopping" || Boolean(localEngineWait(row)));
    useEffect(() => { void refresh(); return () => { sequence.current++; }; }, [refresh]);
    useEffect(() => {
        const update = () => { if (!document.hidden) void refresh(); };
        const id = setInterval(update, transitioning ? 2500 : 10_000);
        document.addEventListener("visibilitychange", update);
        return () => { clearInterval(id); document.removeEventListener("visibilitychange", update); };
    }, [refresh, transitioning]);
    const locked = view.issue === "server-token" || view.issue === "browser-token" || view.issue === "wrong-token";
    return (
        <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Space><Typography.Title level={5} style={{ margin: 0 }}>本机引擎</Typography.Title><Button size="small" onClick={() => void refresh()}>刷新状态</Button></Space>
            <Typography.Text type="secondary">启动 Media2API 所在主机上的已安装引擎。保存参数不会重启运行中的引擎；只有通过引擎健康检查才会显示在线。检查更新不会安装软件。支持直接更新时，检查结果里会显示“立即更新”，更新过程会实时显示阶段与下载进度。</Typography.Text>
            {view.issue && <Alert type="warning" showIcon message={accessMessages[view.issue]}
                action={(view.issue === "browser-token" || view.issue === "wrong-token") && <Button size="small" onClick={onOpenTokenSettings}>打开接口设置</Button>} />}
            {!view.issue && <CustomCallsCard calls={view.calls} handoff={view.callsHandoff} refresh={refresh} />}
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
