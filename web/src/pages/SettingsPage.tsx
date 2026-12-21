import { useEffect, useState } from "react";
import { Alert, App as AntApp, Button, Card, Descriptions, Input, InputNumber, Space, Switch, Tag, Typography } from "antd";
import { api } from "../api";
import { TextModelDefaultsCard } from "./settings-sections/TextModelDefaultsCard";

type SettingsState = Awaited<ReturnType<typeof api.settingsState>>;
type Values = SettingsState["values"];
const SECTIONS = {
    root: ["comfyui.localRootDir"],
    timing: ["comfy.offlineGraceMs", "comfy.offlinePollMs", "comfy.submitAttempts", "comfy.submitRetryMs", "comfy.stallTimeoutMs"],
    stats: ["stats.maxScanLogs"],
    retention: ["data.retention.logDays", "data.retention.eventDays"],
} as const;
type Section = keyof typeof SECTIONS;
type TimingKey = typeof SECTIONS.timing[number];

/**
 * 杂项设置：集中管理引擎级默认值与开关。
 */
export function SettingsPage() {
    const { message } = AntApp.useApp();
    const [state, setState] = useState<SettingsState | null>(null);
    const [loading, setLoading] = useState(false);
    const [rootDir, setRootDir] = useState("");
    const [savingRoot, setSavingRoot] = useState(false);
    const [timingDraft, setTimingDraft] = useState<Record<TimingKey, number | null>>({
        "comfy.offlineGraceMs": null, "comfy.offlinePollMs": null, "comfy.submitAttempts": null, "comfy.submitRetryMs": null, "comfy.stallTimeoutMs": null,
    });
    const [savingTiming, setSavingTiming] = useState(false);
    const [statsScanDraft, setStatsScanDraft] = useState<number | null>(null);
    const [retentionDraft, setRetentionDraft] = useState<{ logDays: number; eventDays: number }>({ logDays: 0, eventDays: 0 });
    const [savingRetention, setSavingRetention] = useState(false);
    const [savingStatsScan, setSavingStatsScan] = useState(false);

    function hydrate(section: Section, values: Values) {
        switch (section) {
            case "root": setRootDir(values["comfyui.localRootDir"] || ""); break;
            case "timing":
                setTimingDraft({
                    "comfy.offlineGraceMs": values["comfy.offlineGraceMs"],
                    "comfy.offlinePollMs": values["comfy.offlinePollMs"],
                    "comfy.submitAttempts": values["comfy.submitAttempts"],
                    "comfy.submitRetryMs": values["comfy.submitRetryMs"],
                    "comfy.stallTimeoutMs": values["comfy.stallTimeoutMs"],
                });
                break;
            case "stats": setStatsScanDraft(values["stats.maxScanLogs"]); break;
            case "retention": setRetentionDraft({
                logDays: values["data.retention.logDays"] ?? 0,
                eventDays: values["data.retention.eventDays"] ?? 0,
            }); break;
        }
    }

    useEffect(() => {
        let active = true;
        setLoading(true);
        api.settingsState()
            .then((value) => {
                if (!active) return;
                setState(value);
                for (const key of Object.keys(SECTIONS) as Section[]) hydrate(key, value.values);
            })
            .catch((error: Error) => { if (active) message.error(error.message); })
            .finally(() => { if (active) setLoading(false); });
        return () => { active = false; };
    }, [message]);

    // A save response contains every setting. Only commit the keys owned by this
    // request, so concurrent writes and drafts on other cards stay independent.
    const mergeValues = (keys: readonly (keyof Values)[], values: Values) => {
        const part = Object.fromEntries(keys.map(key => [key, values[key]]));
        setState(prev => prev && { ...prev, values: { ...prev.values, ...part } });
    };
    const commit = async (section: Section, patch: Record<string, string | number>, done: string) => {
        const busy = { root: setSavingRoot, timing: setSavingTiming, stats: setSavingStatsScan, retention: setSavingRetention }[section];
        busy(true);
        try {
            const next = await api.saveSettings(patch);
            mergeValues(SECTIONS[section], next.values);
            hydrate(section, next.values);
            message.success(done);
            if (section === "root") {
                try {
                    const { diagnostics } = await api.settingsState();
                    setState(prev => prev && { ...prev, diagnostics });
                } catch { message.warning("根目录已保存，未能刷新本地落盘状态"); }
            }
        } catch (error) { message.error((error as Error).message); }
        finally { busy(false); }
    };
    const diag = state?.diagnostics;
    const values = state?.values;
    const rootDirty = !!values && rootDir.trim() !== (values["comfyui.localRootDir"] || "");
    const saveRoot = () => commit("root", { "comfyui.localRootDir": rootDir.trim() }, "ComfyUI 根目录已保存");

    const toggle = (key: "comfyui.releaseBeforeRepeat" | "text.exposeModels", value: boolean) => {
        api.saveSettings({ [key]: value })
            .then((next) => { mergeValues([key], next.values); message.success("已保存"); })
            .catch((error: Error) => message.error(error.message));
    };

    const timingDirty = !!values && SECTIONS.timing.some(k => timingDraft[k] !== values[k]);
    const saveTiming = () => commit("timing",
        Object.fromEntries(SECTIONS.timing.flatMap(k => timingDraft[k] === null ? [] : [[k, timingDraft[k]]])),
        "时延设置已保存，立即生效（无需重启）");
    const resetTiming = () => commit("timing", Object.fromEntries(SECTIONS.timing.map(k => [k, ""])), "已恢复默认");
    const retentionDirty = !!values && (retentionDraft.logDays !== values["data.retention.logDays"] || retentionDraft.eventDays !== values["data.retention.eventDays"]);
    const saveRetention = () => commit("retention", {
        "data.retention.logDays": retentionDraft.logDays, "data.retention.eventDays": retentionDraft.eventDays,
    }, "保留期已保存，下次清理时生效");
    const resetRetention = () => commit("retention", {
        "data.retention.logDays": "", "data.retention.eventDays": "",
    }, "已恢复默认（不清理）");
    const statsScanDirty = !!values && statsScanDraft !== values["stats.maxScanLogs"];
    const saveStatsScan = () => commit("stats", { "stats.maxScanLogs": statsScanDraft ?? 20_000 }, "统计扫描上限已保存，立即生效");
    const resetStatsScan = () => commit("stats", { "stats.maxScanLogs": "" }, "已恢复默认");

    const timingFields: Array<{ key: TimingKey; label: string; hint: string; min: number; max: number; step: number }> = [
        { key: "comfy.offlineGraceMs", label: "掉线观察窗口", hint: "ComfyUI 掉线后判失败前的等待。太小会在重启加载模型时误杀任务（10s~10min）。", min: 10_000, max: 600_000, step: 1_000 },
        { key: "comfy.offlinePollMs", label: "掉线探活间隔", hint: "观察期内多久按 clientId 复查一次。调小几乎无代价（1s~30s）。", min: 1_000, max: 30_000, step: 500 },
        { key: "comfy.submitAttempts", label: "提交重试次数", hint: "连接被拒时的最多重试次数（请求未发出，安全）。1~60。", min: 1, max: 60, step: 1 },
        { key: "comfy.submitRetryMs", label: "提交重试间隔", hint: "每次重试之间的等待（100ms~30s）。", min: 100, max: 30_000, step: 100 },
        { key: "comfy.stallTimeoutMs", label: "无进展超时", hint: "任务开始执行后多久没有任何进度/预览/节点事件就判卡住并停止。默认 30 分钟（1min~4h，0=关闭）。", min: 0, max: 14_400_000, step: 60_000 },
    ];

    return (
        <div className="engine-page">
            <div className="page-header">
                <div>
                    <Typography.Title level={4} style={{ margin: 0 }}>杂项设置</Typography.Title>
                    <Typography.Text type="secondary">
                        集中管理文字模型默认值、ComfyUI 连接和引擎运行设置。
                    </Typography.Text>
                </div>
            </div>

            <TextModelDefaultsCard />

            {diag && !diag.localStagingReady && (
                <Alert
                    type="warning"
                    showIcon
                    message="本地落盘未就绪：参考图上传会退化成 HTTP /upload/image"
                    description={
                        <span>
                            给 ComfyUI 配上本机根目录后，参考图会直接平铺到 input/，不再依赖 8188 在线。
                            未配置时只要 ComfyUI 一关，上传就会 <code>TypeError: fetch failed</code>。
                            {diag.localInputDir ? ` 当前 input/：${diag.localInputDir}` : ""}
                        </span>
                    }
                />
            )}
            {diag?.localStagingReady && (
                <Alert type="success" showIcon message="本地落盘已就绪：参考图直接写入 ComfyUI input/，无需 HTTP 上传" />
            )}

            <Card title="ComfyUI 连接" loading={loading && !state} size="small">
                <Space direction="vertical" size="middle" style={{ width: "100%" }}>
                    <div>
                        <Typography.Text strong>本机 ComfyUI 根目录</Typography.Text>
                        <Typography.Paragraph type="secondary" style={{ margin: "4px 0 8px", fontSize: 12 }}>
                            需包含 <code>main.py</code> 和 <code>input/</code>，且不能与引擎媒体库同目录。留空则清除（回退 HTTP 上传，不推荐）。
                        </Typography.Paragraph>
                        <Space.Compact style={{ width: "100%" }}>
                            <Input
                                placeholder="D:\ComfyUIV16\ComfyUI"
                                disabled={!state || savingRoot}
                                value={rootDir}
                                onChange={(e) => setRootDir(e.target.value)}
                                onPressEnter={saveRoot}
                                allowClear
                            />
                            <Button type="primary" loading={savingRoot} disabled={!rootDirty} onClick={saveRoot}>保存</Button>
                        </Space.Compact>
                    </div>
                    {diag && (
                        <Descriptions size="small" column={1} bordered>
                            <Descriptions.Item label="ComfyUI 地址">{diag.comfyuiUrl}</Descriptions.Item>
                            <Descriptions.Item label="本地落盘">
                                <Tag color={diag.localStagingReady ? "green" : "red"}>{diag.localStagingReady ? "就绪" : "未就绪"}</Tag>
                            </Descriptions.Item>
                            <Descriptions.Item label="数据目录">{diag.dataDir}</Descriptions.Item>
                        </Descriptions>
                    )}
                </Space>
            </Card>

            <Card title="生成行为" loading={loading && !state} size="small" extra={<Typography.Text type="secondary" style={{ fontSize: 11 }}>开关改动立即保存</Typography.Text>}>
                <Space direction="vertical" size="middle" style={{ width: "100%" }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 }}>
                        <div>
                            <Typography.Text strong>连续分段前立即释放模型</Typography.Text>
                            <div><Typography.Text type="secondary" style={{ fontSize: 12 }}>每段之间清空执行缓存与权重，显存更干净但会重复加载模型。</Typography.Text></div>
                        </div>
                        <Switch
                            checked={Boolean(values?.["comfyui.releaseBeforeRepeat"])}
                            onChange={(v) => toggle("comfyui.releaseBeforeRepeat", v)}
                        />
                    </div>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 }}>
                        <div>
                            <Typography.Text strong>对外暴露文字模型</Typography.Text>
                            <div><Typography.Text type="secondary" style={{ fontSize: 12 }}>打开后 /v1/models 会列出文字模型；默认关闭。</Typography.Text></div>
                        </div>
                        <Switch
                            checked={Boolean(values?.["text.exposeModels"])}
                            onChange={(v) => toggle("text.exposeModels", v)}
                        />
                    </div>
                </Space>
            </Card>

            <Card
                title="时延与容错"
                size="small"
                loading={loading && !state}
                extra={<Space><Button size="small" onClick={resetTiming} disabled={!state} loading={savingTiming}>恢复默认</Button><Button size="small" type="primary" onClick={saveTiming} loading={savingTiming} disabled={!timingDirty}>保存</Button></Space>}
            >
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 0 }}>
                    改动立即生效，无需重启。优先级：这里的值 &gt; 进程环境变量 &gt; 内置默认。改小掉线窗口＝更快报错，但 ComfyUI 重启加载大模型时任务可能被误判失败。
                </Typography.Paragraph>
                <Space direction="vertical" size="middle" style={{ width: "100%" }}>
                    {timingFields.map((field) => (
                        <div key={field.key} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 }}>
                            <div style={{ flex: 1 }}>
                                <Typography.Text strong>{field.label}</Typography.Text>
                                <div><Typography.Text type="secondary" style={{ fontSize: 12 }}>{field.hint}</Typography.Text></div>
                            </div>
                            <InputNumber
                                min={field.min}
                                max={field.max}
                                step={field.step}
                                disabled={!state || savingTiming}
                                aria-label={field.label}
                                value={timingDraft[field.key]}
                                onChange={(v) => setTimingDraft((prev) => ({ ...prev, [field.key]: v }))}
                                style={{ width: 130 }}
                                addonAfter={field.key.includes("Ms") ? "ms" : "次"}
                            />
                        </div>
                    ))}
                </Space>
            </Card>

            <Card
                title="统计扫描上限"
                size="small"
                loading={loading && !state}
                extra={<Space><Button size="small" onClick={resetStatsScan} disabled={!state} loading={savingStatsScan}>恢复默认</Button><Button size="small" type="primary" onClick={saveStatsScan} loading={savingStatsScan} disabled={!statsScanDirty}>保存</Button></Space>}
            >
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 0 }}>
                    「统计」页一次最多读取的生成日志条数（100~100000，默认 20000）。改大能覆盖更久的历史，但一次读取更多日志会更慢；改动立即生效，无需重启。优先级：这里的值 &gt; 环境变量 &gt; 内置默认。
                </Typography.Paragraph>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 }}>
                    <div style={{ flex: 1 }}>
                        <Typography.Text strong>最大扫描日志数</Typography.Text>
                        <div><Typography.Text type="secondary" style={{ fontSize: 12 }}>超出时统计页会明确提示结果不完整，不会静默给出偏低的平均值。</Typography.Text></div>
                    </div>
                    <InputNumber
                        min={100}
                        max={100_000}
                        step={1000}
                        disabled={!state || savingStatsScan}
                        aria-label="最大扫描日志数"
                        value={statsScanDraft}
                        onChange={setStatsScanDraft}
                        style={{ width: 130 }}
                        addonAfter="条"
                    />
                </div>
            </Card>


            <Card
                title="数据保留期"
                size="small"
                loading={loading && !state}
                extra={<Space><Button size="small" onClick={resetRetention} disabled={!state} loading={savingRetention}>恢复默认</Button><Button size="small" type="primary" onClick={saveRetention} loading={savingRetention} disabled={!retentionDirty}>保存</Button></Space>}
            >
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 0 }}>
                    按天数自动删除旧的生成日志与任务事件，0 表示不清理（默认，保持现状）。任务记录与媒体文件不会被删除——产物可能已被画布或外部客户端引用，删掉文件会让已有链接变成 404。清理在启动时执行一次，之后每 6 小时一次。
                </Typography.Paragraph>
                <Space size={32} wrap>
                    <div>
                        <Typography.Text strong>生成日志</Typography.Text>
                        <div style={{ marginTop: 6 }}>
                            <InputNumber
                                min={0}
                                max={3650}
                                disabled={!state || savingRetention}
                                aria-label="生成日志保留天数"
                                value={retentionDraft.logDays}
                                onChange={(v) => setRetentionDraft((prev) => ({ ...prev, logDays: v ?? 0 }))}
                                addonAfter="天前"
                                style={{ width: 150 }}
                            />
                        </div>
                    </div>
                    <div>
                        <Typography.Text strong>任务事件</Typography.Text>
                        <div style={{ marginTop: 6 }}>
                            <InputNumber
                                min={0}
                                max={3650}
                                disabled={!state || savingRetention}
                                aria-label="任务事件保留天数"
                                value={retentionDraft.eventDays}
                                onChange={(v) => setRetentionDraft((prev) => ({ ...prev, eventDays: v ?? 0 }))}
                                addonAfter="天前"
                                style={{ width: 150 }}
                            />
                        </div>
                    </div>
                </Space>
            </Card>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                只读诊断项（ComfyUI 地址、本地落盘状态、数据目录）来自运行状态，不在此页编辑。
            </Typography.Text>
        </div>
    );
}
