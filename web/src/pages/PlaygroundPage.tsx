import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
    Alert, App as AntApp, Button, Card, Collapse, Divider, Empty, Input, InputNumber, Select, Space, Spin, Switch, Tabs, Tag, Tooltip, Typography, Upload,
} from "antd";
import type { UploadFile } from "antd";
import { api, getToken, type ExposedModel, type ExposedModelDetail, type ModelFieldSpec } from "../api";

type Cap = "text" | "image" | "video" | "audio";
type ParamValue = string | number | boolean | undefined;

type Attempt = {
    key: string;
    at: string;
    cap: Cap;
    model: string;
    prompt: string;
    ms: number;
    status: number;
    ok: boolean;
    text?: string;
    mediaUrls?: string[];
    taskId?: string;
    channel?: string;
    raw?: string;
    error?: string;
    streaming?: boolean;
    request?: string;
};

const CAP_LABEL: Record<Cap, string> = { text: "文字", image: "图片", video: "视频", audio: "音频" };
const CAP_COLOR: Record<Cap, string> = { text: "green", image: "blue", video: "purple", audio: "cyan" };
const EXAMPLE: Record<Cap, string> = {
    text: "用一句话介绍你自己",
    image: "一只橘猫躺在木质窗台上晒太阳，午后柔光，浅景深",
    video: "镜头缓慢推近，海面泛着夕阳的金光，帆船从右侧划过",
    audio: "你好，这是一段试用语音",
};

/** 对话类（chat/completions）专用参数：不是工作流字段，直接进请求体。 */
const CHAT_PARAMS: Array<{ key: string; label: string; type: "number" | "text" | "select"; options?: string[]; placeholder?: string }> = [
    { key: "temperature", label: "temperature", type: "number", placeholder: "0–2" },
    { key: "top_p", label: "top_p", type: "number", placeholder: "0–1" },
    { key: "max_tokens", label: "max_tokens", type: "number", placeholder: "最大输出 token" },
    { key: "seed", label: "seed", type: "number", placeholder: "上游支持才有用" },
    { key: "presence_penalty", label: "presence_penalty", type: "number", placeholder: "-2–2" },
    { key: "frequency_penalty", label: "frequency_penalty", type: "number", placeholder: "-2–2" },
    { key: "stop", label: "stop", type: "text", placeholder: "多个用 | 分隔" },
    { key: "response_format", label: "response_format", type: "select", options: ["", "text", "json_object"] },
];

/** 工作流生成类参数：label 与控件类型；是否可用由模型 roles 决定（未绑定的置灰）。 */
const MEDIA_PARAM_LABEL: Record<string, { label: string; type: "number" | "text" | "size" }> = {
    prompt: { label: "提示词", type: "text" },
    negative_prompt: { label: "负面提示词", type: "text" },
    size: { label: "尺寸 size", type: "size" },
    seed: { label: "种子 seed", type: "number" },
    steps: { label: "步数 steps", type: "number" },
    cfg: { label: "CFG", type: "number" },
    guidance: { label: "guidance", type: "number" },
    fps: { label: "帧率 fps", type: "number" },
    frames: { label: "帧数 frames", type: "number" },
    seconds: { label: "时长 seconds", type: "number" },
    voice: { label: "音色 voice", type: "text" },
    speed: { label: "语速 speed", type: "number" },
    language: { label: "语言 language", type: "text" },
    quality: { label: "quality", type: "text" },
    style: { label: "style", type: "text" },
};

const SIZE_OPTIONS = ["", "1024x1024", "1536x1024", "1024x1536", "1792x1024", "1024x1792", "1280x720", "720x1280", "1920x1080", "1080x1920"];

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const token = getToken();
    return { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra };
}

function toSeconds(ms: number): string {
    return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function isMediaField(spec: ModelFieldSpec): boolean {
    return spec.type === "image" || spec.type === "video" || spec.type === "audio";
}

/**
 * 试用页：拿 /v1/models 暴露的模型，按能力发请求，参数尽量铺全。
 *
 * 参数四层，与引擎取值顺序一致（后者覆盖前者）：
 *   1. 标准参数（OpenAI 名字：size / seed / steps / cfg / fps / seconds / voice …）→ 按字段角色落
 *   2. 模型字段（params{} 里按 field id / 名字 / 节点.输入 点名，最具体）
 *   3. 参考素材（multipart images/audios/videos）
 *   4. 原始 JSON（整包覆盖）
 */
export function PlaygroundPage() {
    const { message } = AntApp.useApp();
    const [models, setModels] = useState<ExposedModel[]>([]);
    const [loading, setLoading] = useState(false);
    const [cap, setCap] = useState<Cap>("text");
    const [selected, setSelected] = useState<Record<Cap, string | undefined>>({ text: undefined, image: undefined, video: undefined, audio: undefined });
    const [detail, setDetail] = useState<ExposedModelDetail | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [prompt, setPrompt] = useState("");
    const [systemPrompt, setSystemPrompt] = useState("");
    const [std, setStd] = useState<Record<string, ParamValue>>({});
    const [fieldValues, setFieldValues] = useState<Record<string, ParamValue>>({});
    const [files, setFiles] = useState<{ images: UploadFile[]; audios: UploadFile[]; videos: UploadFile[] }>({ images: [], audios: [], videos: [] });
    const [advanced, setAdvanced] = useState("");
    const [showAllFields, setShowAllFields] = useState(false);
    const [dryRun, setDryRun] = useState(false);
    const [stream, setStream] = useState(true);
    const [running, setRunning] = useState(false);
    const [attempts, setAttempts] = useState<Attempt[]>([]);
    const abortRef = useRef<AbortController | null>(null);

    const refresh = useCallback(() => {
        setLoading(true);
        api.exposedModels()
            .then((value) => {
                setModels(value.data);
                setSelected((prev) => {
                    const next = { ...prev };
                    for (const key of ["text", "image", "video", "audio"] as Cap[]) {
                        const first = value.data.find((item) => (item.capability ?? "workflow") === key);
                        if (!next[key] || !value.data.some((item) => item.id === next[key])) next[key] = first?.id;
                    }
                    return next;
                });
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    }, [message]);

    useEffect(() => { refresh(); }, [refresh]);

    const byCap = useMemo(() => {
        const map: Record<Cap, ExposedModel[]> = { text: [], image: [], video: [], audio: [] };
        for (const model of models) {
            const key = (model.capability ?? "workflow") as Cap;
            if (map[key]) map[key].push(model);
        }
        return map;
    }, [models]);

    const caps = (["text", "image", "video", "audio"] as Cap[]).filter((key) => byCap[key].length > 0);
    const activeModel = selected[cap];

    useEffect(() => {
        if (caps.length && !caps.includes(cap)) setCap(caps[0] as Cap);
    }, [caps, cap]);

    // 切模型/能力：拉模型规格，并清掉上一层参数（同名参数跨模型串味比空着更难查）
    useEffect(() => {
        setStd({});
        setFieldValues({});
        setFiles({ images: [], audios: [], videos: [] });
        setDetail(null);
        if (!activeModel || cap === "text") return;
        setDetailLoading(true);
        api.exposedModelDetail(activeModel)
            .then((value) => setDetail(value))
            .catch((error: Error) => message.error(`读模型规格失败：${error.message}`))
            .finally(() => setDetailLoading(false));
    }, [activeModel, cap, message]);

    const roles = detail?.standard_params?.roles ?? [];

    /** openai_param → 绑没绑上（置灰用）+ 落到哪个字段 */
    const paramBinding = useMemo(() => {
        const map = new Map<string, { bound: boolean; field?: string | null }>();
        for (const role of roles) {
            const param = role.openai_param;
            if (!param) continue;
            const prev = map.get(param);
            const bound = Boolean(role.bound);
            if (!prev || (!prev.bound && bound)) map.set(param, { bound, field: role.field });
        }
        return map;
    }, [roles]);

    const coveredFields = useMemo(() => {
        const set = new Set<string>();
        for (const role of roles) if (role.bound && role.field) set.add(role.field);
        return set;
    }, [roles]);

    const customFields = useMemo(() => {
        const all = (detail?.parameter_spec ?? []).filter((spec) => !spec.is_prompt && !isMediaField(spec));
        return showAllFields ? all : all.filter((spec) => !coveredFields.has(spec.id));
    }, [detail, coveredFields, showAllFields]);

    const mediaSlots = detail?.media_inputs ?? { images: [], videos: [], audios: [] };
    const imageCounts = (detail?.image_input?.counts ?? []) as number[];

    const pushAttempt = (attempt: Attempt) => setAttempts((list) => [attempt, ...list].slice(0, 30));
    const patchAttempt = (key: string, patch: Partial<Attempt>) =>
        setAttempts((list) => list.map((item) => (item.key === key ? { ...item, ...patch } : item)));

    /* -------------------------------------------------------------- 请求体 */

    const cleanStd = (): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(std)) {
            if (value === undefined || value === "" || value === null) continue;
            if (key === "stop" && typeof value === "string") {
                const list = value.split("|").map((item) => item.trim()).filter(Boolean);
                if (list.length) out.stop = list;
                continue;
            }
            out[key] = value;
        }
        return out;
    };

    const cleanFields = (): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(fieldValues)) {
            if (value === undefined || value === "" || value === null) continue;
            out[key] = value;
        }
        return out;
    };

    const buildBody = (model: string, asDryRun: boolean): Record<string, unknown> => {
        const base: Record<string, unknown> = { model };
        const standard = cleanStd();
        if (cap === "text") {
            const messages: Array<{ role: string; content: string }> = [];
            if (systemPrompt.trim()) messages.push({ role: "system", content: systemPrompt.trim() });
            messages.push({ role: "user", content: prompt });
            Object.assign(base, { messages, stream }, standard);
        } else if (cap === "audio") {
            Object.assign(base, { input: prompt }, standard);
        } else {
            Object.assign(base, { prompt }, standard);
        }
        const fields = cleanFields();
        if (Object.keys(fields).length) base.params = fields;
        if (asDryRun && cap !== "text") base.dry_run = true;
        if (advanced.trim()) {
            let extra: unknown;
            try {
                extra = JSON.parse(advanced);
            } catch {
                throw new Error("原始 JSON 解析失败");
            }
            if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw new Error("原始 JSON 必须是对象");
            Object.assign(base, extra as Record<string, unknown>);
        }
        return base;
    };

    const buildInit = (body: Record<string, unknown>): RequestInit => {
        const hasFiles = files.images.length + files.audios.length + files.videos.length > 0;
        if (!hasFiles) {
            return { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(body) };
        }
        // multipart：文本部分只能是字符串；params/overrides/fields 引擎会尝试 JSON.parse
        const form = new FormData();
        for (const [key, value] of Object.entries(body)) {
            if (key === "messages") {
                form.append("prompt", prompt);
                continue;
            }
            if (key === "params" || key === "overrides" || key === "fields") {
                form.append(key, JSON.stringify(value));
                continue;
            }
            form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
        }
        for (const [kind, list] of Object.entries(files)) {
            for (const file of list) {
                if (file.originFileObj) form.append(kind, file.originFileObj as File);
            }
        }
        return { method: "POST", headers: authHeaders(), body: form };
    };

    /* -------------------------------------------------------------- 发送 */

    const runText = async (key: string, init: RequestInit, started: number) => {
        const controller = new AbortController();
        abortRef.current = controller;
        const response = await fetch("/v1/chat/completions", { ...init, signal: controller.signal });
        if (!response.ok) {
            const body = await response.text();
            patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: body.slice(0, 400), raw: body.slice(0, 4000) });
            return;
        }
        if (!stream) {
            const body = await response.text();
            let text = "";
            try {
                text = String((JSON.parse(body) as { choices?: Array<{ message?: { content?: string } }> }).choices?.[0]?.message?.content ?? "");
            } catch { text = body; }
            patchAttempt(key, {
                ok: true, status: response.status, ms: Date.now() - started, text, raw: body.slice(0, 8000),
                channel: decodeURIComponent(response.headers.get("x-channel") ?? "") || undefined,
                taskId: response.headers.get("x-task-id") ?? undefined,
            });
            return;
        }
        const reader = response.body?.getReader();
        if (!reader) { patchAttempt(key, { ok: false, status: 502, ms: Date.now() - started, error: "响应没有 body" }); return; }
        const decoder = new TextDecoder();
        let buffer = "";
        let text = "";
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("data:")) continue;
                const payload = trimmed.slice(5).trim();
                if (!payload || payload === "[DONE]") continue;
                try {
                    const chunk = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
                    const piece = chunk.choices?.[0]?.delta?.content;
                    if (piece) {
                        text += piece;
                        patchAttempt(key, { text, streaming: true, ms: Date.now() - started });
                    }
                } catch { /* keep-alive / 非 JSON 行 */ }
            }
        }
        patchAttempt(key, {
            ok: true, status: response.status, streaming: false, text, ms: Date.now() - started,
            channel: decodeURIComponent(response.headers.get("x-channel") ?? "") || undefined,
            taskId: response.headers.get("x-task-id") ?? undefined,
        });
    };

    const runImage = async (key: string, init: RequestInit, started: number) => {
        const response = await fetch("/v1/images/generations", init);
        const body = await response.text();
        if (!response.ok) {
            patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: body.slice(0, 400), raw: body.slice(0, 4000) });
            return;
        }
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { /* 非 JSON */ }
        if (parsed.object === "params_preview") {
            patchAttempt(key, { ok: true, status: response.status, ms: Date.now() - started, text: "参数预演（dry_run）：没有真正出图", raw: JSON.stringify(parsed, null, 2) });
            return;
        }
        const urls = ((parsed.data as Array<{ url?: string; b64_json?: string }> | undefined) ?? [])
            .map((item) => item.url ?? (item.b64_json ? `data:image/png;base64,${item.b64_json}` : ""))
            .filter(Boolean);
        patchAttempt(key, { ok: true, status: response.status, ms: Date.now() - started, mediaUrls: urls, raw: body.slice(0, 8000) });
    };

    const runVideo = async (key: string, init: RequestInit, started: number) => {
        const response = await fetch("/v1/videos", init);
        const body = await response.text();
        if (!response.ok) {
            patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: body.slice(0, 400), raw: body.slice(0, 4000) });
            return;
        }
        const parsed = JSON.parse(body) as Record<string, unknown> & { id?: string };
        if (parsed.object === "params_preview") {
            patchAttempt(key, { ok: true, status: response.status, ms: Date.now() - started, text: "参数预演（dry_run）：没有提交任务", raw: JSON.stringify(parsed, null, 2) });
            return;
        }
        const taskId = parsed.id ?? "";
        patchAttempt(key, { ok: true, status: response.status, taskId, raw: body.slice(0, 4000), text: "任务已提交，等待出片…" });
        for (let round = 0; round < 300; round += 1) {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            const detailResponse = await fetch(`/v1/videos/${encodeURIComponent(taskId)}`, { headers: authHeaders() });
            const video = await detailResponse.json() as { status?: string; progress?: number; urls?: string[]; error?: { message?: string } };
            patchAttempt(key, { text: `任务 ${video.status} ${Math.round((video.progress ?? 0) * 100)}%` });
            if (video.status === "completed") {
                patchAttempt(key, { mediaUrls: video.urls ?? [], text: undefined, ms: Date.now() - started });
                return;
            }
            if (video.status === "failed") {
                patchAttempt(key, { ok: false, error: video.error?.message ?? "生成失败", ms: Date.now() - started });
                return;
            }
        }
        patchAttempt(key, { ok: false, error: "等待超时（10 分钟）" });
    };

    const runAudio = async (key: string, init: RequestInit, started: number) => {
        const response = await fetch("/v1/audio/speech", init);
        const type = response.headers.get("content-type") ?? "";
        if (!response.ok || type.includes("application/json")) {
            const body = await response.text();
            try {
                const parsed = JSON.parse(body) as { object?: string; error?: { message?: string } };
                if (parsed.object === "params_preview") {
                    patchAttempt(key, { ok: true, status: response.status, ms: Date.now() - started, text: "参数预演（dry_run）", raw: JSON.stringify(parsed, null, 2) });
                    return;
                }
                patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: parsed.error?.message ?? body.slice(0, 400), raw: body.slice(0, 4000) });
            } catch {
                patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: body.slice(0, 400) });
            }
            return;
        }
        const blob = await response.blob();
        patchAttempt(key, {
            ok: true, status: response.status, ms: Date.now() - started,
            mediaUrls: [URL.createObjectURL(blob)],
            raw: `${type} · ${(blob.size / 1024).toFixed(1)} KB`,
        });
    };

    const submit = (asDryRun = false) => {
        if (!activeModel) { message.warning("先选一个模型"); return; }
        if (!prompt.trim()) { message.warning("写点内容再发"); return; }
        let body: Record<string, unknown>;
        let init: RequestInit;
        try {
            body = buildBody(activeModel, asDryRun);
            init = buildInit(body);
        } catch (error) {
            message.error((error as Error).message);
            return;
        }
        const key = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const started = Date.now();
        pushAttempt({
            key,
            at: new Date().toISOString(),
            cap,
            model: activeModel,
            prompt: prompt.trim(),
            ms: 0,
            status: 0,
            ok: true,
            streaming: cap === "text" && stream,
            request: JSON.stringify(body, null, 2).slice(0, 4000),
        });
        setRunning(true);
        const runner = cap === "text" ? runText : cap === "image" ? runImage : cap === "video" ? runVideo : runAudio;
        runner(key, init, started)
            .catch((error: Error) => patchAttempt(key, { ok: false, error: error.message }))
            .finally(() => setRunning(false));
    };

    /* -------------------------------------------------------------- 参数控件 */

    const renderFieldInput = (spec: ModelFieldSpec) => {
        const value = fieldValues[spec.id];
        const setValue = (next: ParamValue) => setFieldValues((prev) => ({ ...prev, [spec.id]: next }));
        if (spec.type === "boolean") {
            return (
                <Select
                    size="small"
                    allowClear
                    style={{ width: "100%" }}
                    value={value === undefined ? undefined : value ? "true" : "false"}
                    onChange={(next) => setValue(next === undefined ? undefined : next === "true")}
                    placeholder={spec.default === true ? "默认 开" : spec.default === false ? "默认 关" : "不传"}
                    options={[{ value: "true", label: "开" }, { value: "false", label: "关" }]}
                />
            );
        }
        if (spec.options?.length) {
            return (
                <Select
                    size="small"
                    allowClear
                    style={{ width: "100%" }}
                    value={value as string | undefined}
                    onChange={(next) => setValue(next)}
                    placeholder={spec.default !== undefined ? String(spec.default) : "默认"}
                    options={spec.options.map((option) => ({ value: option, label: option }))}
                />
            );
        }
        if (spec.type === "number" || spec.type === "int" || spec.type === "float") {
            return (
                <InputNumber
                    size="small"
                    style={{ width: "100%" }}
                    value={value as number | undefined}
                    onChange={(next) => setValue(next ?? undefined)}
                    min={spec.min}
                    max={spec.max}
                    step={spec.step ?? 1}
                    placeholder={spec.default !== undefined ? String(spec.default) : "默认"}
                />
            );
        }
        return (
            <Input
                size="small"
                value={value as string | undefined}
                onChange={(event) => setValue(event.target.value)}
                placeholder={spec.default !== undefined ? String(spec.default) : "默认"}
            />
        );
    };

    const renderStandardInput = (param: string) => {
        const meta = MEDIA_PARAM_LABEL[param] ?? { label: param, type: "text" as const };
        const binding = paramBinding.get(param);
        const disabled = Boolean(detail) && binding ? !binding.bound : false;
        const value = std[param];
        const setValue = (next: ParamValue) => setStd((prev) => ({ ...prev, [param]: next }));
        const control = meta.type === "size"
            ? (
                <Select
                    size="small"
                    style={{ width: "100%" }}
                    value={value as string | undefined}
                    onChange={(next) => setValue(next)}
                    placeholder="跟随模型默认"
                    options={SIZE_OPTIONS.map((option) => ({ value: option, label: option || "（默认）" }))}
                />
            )
            : meta.type === "number"
                ? <InputNumber size="small" style={{ width: "100%" }} value={value as number | undefined} onChange={(next) => setValue(next ?? undefined)} placeholder="默认" />
                : <Input size="small" value={value as string | undefined} onChange={(event) => setValue(event.target.value)} placeholder="默认" />;
        return (
            <div key={param}>
                <Space size={4} style={{ marginBottom: 2 }}>
                    <Typography.Text style={{ fontSize: 12 }}>{meta.label}</Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 10 }}>
                        {disabled ? "模型未绑定" : binding?.field ? `→ ${binding.field}` : ""}
                    </Typography.Text>
                </Space>
                <Tooltip title={disabled ? "该模型没有绑定这个字段，设了也会被忽略" : ""}>
                    <div style={{ opacity: disabled ? 0.55 : 1 }}>{control}</div>
                </Tooltip>
            </div>
        );
    };

    /** 媒体槽位（image/video/audio/mask）由上传控件负责，不放进参数网格 */
    const MEDIA_PARAMS = new Set(["image", "images", "video", "videos", "audio", "audios", "mask"]);
    const standardParams = detail
        ? Array.from(new Set(
            roles
                .filter((role) => role.openai_param && role.role !== "prompt")
                .map((role) => String(role.openai_param))
                .filter((param) => !MEDIA_PARAMS.has(param)),
        ))
        : [];

    /* -------------------------------------------------------------- 渲染 */

    return (
        <Space direction="vertical" size={14} style={{ width: "100%" }}>
            <Card size="small" title="快速试用" extra={<Button size="small" onClick={refresh} loading={loading}>刷新模型</Button>}>
                <Space direction="vertical" size={10} style={{ width: "100%" }}>
                    <Tabs
                        size="small"
                        activeKey={cap}
                        onChange={(key) => setCap(key as Cap)}
                        items={caps.length ? caps.map((key) => ({
                            key,
                            label: <Space size={6}>{CAP_LABEL[key]}<Tag color={CAP_COLOR[key]} style={{ marginInlineEnd: 0 }}>{byCap[key].length}</Tag></Space>,
                        })) : [{ key: "text", label: "文字", disabled: true }]}
                    />

                    <Space size={8} wrap>
                        <Select
                            size="small"
                            style={{ minWidth: 300, maxWidth: 460 }}
                            showSearch
                            value={activeModel}
                            onChange={(value) => setSelected((prev) => ({ ...prev, [cap]: value }))}
                            placeholder="选模型"
                            options={byCap[cap].map((model) => ({
                                value: model.id,
                                label: model.channel ? `${model.id}（${model.channel}）` : model.id,
                            }))}
                        />
                        {cap === "text" ? <Space size={6}><Typography.Text style={{ fontSize: 12 }}>流式</Typography.Text><Switch size="small" checked={stream} onChange={setStream} /></Space> : null}
                        {cap !== "text" ? <Space size={6}><Typography.Text style={{ fontSize: 12 }}>dry_run</Typography.Text><Switch size="small" checked={dryRun} onChange={setDryRun} /></Space> : null}
                        <Button size="small" onClick={() => setPrompt(EXAMPLE[cap])}>填示例</Button>
                        <Button size="small" onClick={() => { abortRef.current?.abort(); setRunning(false); }} disabled={!running}>中断</Button>
                        <Button size="small" onClick={() => setAttempts([])} disabled={!attempts.length}>清空结果</Button>
                        <span style={{ flex: 1 }} />
                        {cap !== "text" ? <Button size="small" onClick={() => submit(true)} disabled={!caps.length || detailLoading}>预演参数</Button> : null}
                        <Button type="primary" size="small" loading={running} onClick={() => submit()} disabled={!caps.length}>发送</Button>
                    </Space>

                    <Input.TextArea
                        value={prompt}
                        onChange={(event) => setPrompt(event.target.value)}
                        placeholder={`${CAP_LABEL[cap]}输入…（Ctrl/⌘+Enter 发送）`}
                        autoSize={{ minRows: 2, maxRows: 6 }}
                        onKeyDown={(event) => {
                            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
                        }}
                    />
                </Space>
            </Card>

            {cap === "text" ? (
                <Card
                    size="small"
                    title="对话参数"
                    extra={<Typography.Text type="secondary" style={{ fontSize: 11 }}>直接进 /v1/chat/completions 请求体，上游不吃会自动忽略</Typography.Text>}
                >
                    <Space direction="vertical" size={8} style={{ width: "100%" }}>
                        <Input.TextArea
                            value={systemPrompt}
                            onChange={(event) => setSystemPrompt(event.target.value)}
                            placeholder="system（可选）"
                            autoSize={{ minRows: 1, maxRows: 3 }}
                        />
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 10 }}>
                            {CHAT_PARAMS.map((param) => (
                                <div key={param.key}>
                                    <Typography.Text style={{ fontSize: 12 }}>{param.label}</Typography.Text>
                                    {param.type === "number" ? (
                                        <InputNumber
                                            size="small"
                                            style={{ width: "100%" }}
                                            value={std[param.key] as number | undefined}
                                            onChange={(next) => setStd((prev) => ({ ...prev, [param.key]: next ?? undefined }))}
                                            placeholder={param.placeholder}
                                        />
                                    ) : param.type === "select" ? (
                                        <Select
                                            size="small"
                                            style={{ width: "100%" }}
                                            allowClear
                                            value={std[param.key] as string | undefined}
                                            onChange={(next) => setStd((prev) => ({ ...prev, [param.key]: next }))}
                                            options={(param.options ?? []).map((option) => ({ value: option, label: option || "（不传）" }))}
                                        />
                                    ) : (
                                        <Input
                                            size="small"
                                            value={std[param.key] as string | undefined}
                                            onChange={(event) => setStd((prev) => ({ ...prev, [param.key]: event.target.value }))}
                                            placeholder={param.placeholder}
                                        />
                                    )}
                                </div>
                            ))}
                        </div>
                    </Space>
                </Card>
            ) : (
                <Card
                    size="small"
                    loading={detailLoading}
                    title={(
                        <Space size={8} wrap>
                            <span>模型参数</span>
                            {detail?.run_target ? <Tag color={detail.run_target === "cloud" ? "gold" : "default"} style={{ marginInlineEnd: 0 }}>运行位置 {detail.run_target}</Tag> : null}
                            {detail?.standard_params?.supported?.length ? (
                                <Typography.Text type="secondary" style={{ fontSize: 11 }}>已支持：{detail.standard_params.supported.join(" / ")}</Typography.Text>
                            ) : null}
                        </Space>
                    )}
                    extra={(
                        <Space size={6}>
                            <Typography.Text type="secondary" style={{ fontSize: 11 }}>显示全部字段</Typography.Text>
                            <Switch size="small" checked={showAllFields} onChange={setShowAllFields} />
                        </Space>
                    )}
                >
                    <Space direction="vertical" size={12} style={{ width: "100%" }}>
                        {standardParams.length ? (
                            <>
                                <Typography.Text type="secondary" style={{ fontSize: 11 }}>标准参数（OpenAI 名字，引擎按字段角色翻译）</Typography.Text>
                                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))", gap: 10 }}>
                                    {standardParams.map((param) => renderStandardInput(param))}
                                </div>
                                <Divider style={{ margin: "2px 0" }} />
                            </>
                        ) : null}

                        {customFields.length ? (
                            <>
                                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                    模型字段（进 params 对象，点名到具体字段的优先级最高）
                                </Typography.Text>
                                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 10 }}>
                                    {customFields.map((spec) => (
                                        <div key={spec.id}>
                                            <Space size={4} style={{ marginBottom: 2 }}>
                                                <Typography.Text style={{ fontSize: 12 }}>{spec.name || spec.id}</Typography.Text>
                                                <Typography.Text type="secondary" style={{ fontSize: 10 }}>
                                                    {spec.node && spec.input ? `${spec.node}.${spec.input}` : spec.type}{spec.required ? " · 必填" : ""}
                                                </Typography.Text>
                                            </Space>
                                            {renderFieldInput(spec)}
                                        </div>
                                    ))}
                                </div>
                            </>
                        ) : (
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                这个模型的字段都被标准参数覆盖了（打开「显示全部字段」可看原始字段）
                            </Typography.Text>
                        )}

                        <Divider style={{ margin: "2px 0" }} />
                        <Space size={14} wrap align="start">
                            {(["images", "audios", "videos"] as const).map((kind) => (
                                <div key={kind} style={{ minWidth: 240 }}>
                                    <Typography.Text style={{ fontSize: 12 }}>
                                        {kind === "images" ? "参考图 images" : kind === "audios" ? "参考音频 audios" : "参考视频 videos"}
                                        <Typography.Text type="secondary" style={{ fontSize: 10, marginLeft: 6 }}>
                                            槽位 {mediaSlots[kind]?.length ?? 0}
                                            {kind === "images" && imageCounts.length ? `（需要 ${imageCounts.join("/")} 张）` : ""}
                                        </Typography.Text>
                                    </Typography.Text>
                                    <Upload
                                        multiple
                                        fileList={files[kind]}
                                        beforeUpload={() => false}
                                        onChange={({ fileList }) => setFiles((prev) => ({ ...prev, [kind]: fileList.slice(0, 6) }))}
                                        listType="text"
                                    >
                                        <Button size="small">选择文件</Button>
                                    </Upload>
                                </div>
                            ))}
                        </Space>
                        <div>
                            <Space size={6} style={{ marginBottom: 2 }}>
                                <Typography.Text style={{ fontSize: 12 }}>原始 JSON（整包覆盖）</Typography.Text>
                                <Typography.Text type="secondary" style={{ fontSize: 10 }}>写什么都发什么，最后合并</Typography.Text>
                            </Space>
                            <Input.TextArea
                                value={advanced}
                                onChange={(event) => setAdvanced(event.target.value)}
                                placeholder='{"overrides": {"311.text": "..."}, "seed": 42}'
                                autoSize={{ minRows: 2, maxRows: 6 }}
                                style={{ fontFamily: "ui-monospace, monospace", fontSize: 12 }}
                            />
                        </div>
                    </Space>
                </Card>
            )}

            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                {cap === "text" ? "POST /v1/chat/completions" : cap === "image" ? "POST /v1/images/generations" : cap === "video" ? "POST /v1/videos" : "POST /v1/audio/speech"}
                ，与客户端完全同一条链路；「调试」页打开 mock 时这里是假产物。
            </Typography.Text>

            {attempts.length ? attempts.map((attempt) => (
                <Card
                    key={attempt.key}
                    size="small"
                    title={(
                        <Space size={8} wrap>
                            <Tag color={CAP_COLOR[attempt.cap]} style={{ marginInlineEnd: 0 }}>{CAP_LABEL[attempt.cap]}</Tag>
                            <Typography.Text style={{ fontSize: 12 }}>{attempt.model}</Typography.Text>
                            <Tag color={attempt.ok ? "success" : "error"} style={{ marginInlineEnd: 0 }}>{attempt.ok ? (attempt.streaming ? "streaming" : "OK") : `失败 ${attempt.status || ""}`}</Tag>
                            <Typography.Text type="secondary" style={{ fontSize: 11 }}>{toSeconds(attempt.ms)}</Typography.Text>
                            {attempt.channel ? <Tag style={{ marginInlineEnd: 0 }}>{attempt.channel}</Tag> : null}
                            {attempt.taskId ? <Typography.Text type="secondary" copyable={{ text: attempt.taskId }} style={{ fontSize: 11 }}>{attempt.taskId.slice(0, 8)}…</Typography.Text> : null}
                        </Space>
                    )}
                >
                    <Space direction="vertical" size={8} style={{ width: "100%" }}>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis={{ tooltip: attempt.prompt }}>{attempt.prompt}</Typography.Text>
                        {attempt.error ? <Alert type="error" showIcon message={attempt.error} /> : null}
                        {attempt.text ? (
                            <Typography.Paragraph style={{ whiteSpace: "pre-wrap", marginBottom: 0, fontSize: 13 }}>
                                {attempt.text}{attempt.streaming ? <Spin size="small" style={{ marginLeft: 8 }} /> : null}
                            </Typography.Paragraph>
                        ) : null}
                        {attempt.mediaUrls?.length ? (
                            <Space size={8} wrap>
                                {attempt.mediaUrls.map((url) => (
                                    attempt.cap === "image"
                                        ? <img key={url} src={url} alt="产物" style={{ width: 220, borderRadius: 6, border: "1px solid var(--ant-color-border)" }} />
                                        : attempt.cap === "video"
                                            ? <video key={url} src={url} controls style={{ width: 320, borderRadius: 6 }} />
                                            : <audio key={url} src={url} controls style={{ width: 320 }} />
                                ))}
                            </Space>
                        ) : null}
                        {attempt.request || attempt.raw ? (
                            <Collapse
                                size="small"
                                ghost
                                items={[
                                    ...(attempt.request ? [{
                                        key: "req",
                                        label: <Typography.Text type="secondary" style={{ fontSize: 11 }}>请求体</Typography.Text>,
                                        children: <Typography.Paragraph style={{ fontSize: 11, whiteSpace: "pre-wrap", marginBottom: 0, maxHeight: 200, overflow: "auto" }}>{attempt.request}</Typography.Paragraph>,
                                    }] : []),
                                    ...(attempt.raw ? [{
                                        key: "raw",
                                        label: <Typography.Text type="secondary" style={{ fontSize: 11 }}>原始响应</Typography.Text>,
                                        children: <Typography.Paragraph style={{ fontSize: 11, whiteSpace: "pre-wrap", marginBottom: 0, maxHeight: 220, overflow: "auto" }}>{attempt.raw}</Typography.Paragraph>,
                                    }] : []),
                                ]}
                            />
                        ) : null}
                    </Space>
                </Card>
            )) : (
                <Card size="small">
                    <Empty description="还没有请求：选个模型，写点内容，点发送（或 Ctrl+Enter）" />
                </Card>
            )}
        </Space>
    );
}
