import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
    Alert, App as AntApp, Button, Card, Collapse, Empty, Input, Select, Space, Spin, Switch, Tabs, Tag, Tooltip, Typography,
} from "antd";
import { api, getToken, type ExposedModel } from "../api";

type Cap = "text" | "image" | "video" | "audio";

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
};

const CAP_LABEL: Record<Cap, string> = { text: "文字", image: "图片", video: "视频", audio: "音频" };
const CAP_COLOR: Record<Cap, string> = { text: "green", image: "blue", video: "purple", audio: "cyan" };
const EXAMPLE: Record<Cap, string> = {
    text: "用一句话介绍你自己",
    image: "一只橘猫躺在木质窗台上晒太阳，午后柔光，浅景深",
    video: "镜头缓慢推近，海面泛着夕阳的金光，帆船从右侧划过",
    audio: "你好，这是一段试用语音",
};

/** 生成类端点都要带 token（控制台配过才有）。流式/二进制只能自己 fetch，不走 api.ts 的 JSON 封装。 */
function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const token = getToken();
    return { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra };
}

function toSeconds(ms: number): string {
    return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * 试用页：拿 /v1/models 暴露出来的模型，按能力分页直接发请求。
 * 结构与画布首页的 composer 一致：上面选模式/模型/参数 + 输入框，下面是把每次尝试铺成结果流。
 */
export function PlaygroundPage() {
    const { message } = AntApp.useApp();
    const [models, setModels] = useState<ExposedModel[]>([]);
    const [loading, setLoading] = useState(false);
    const [cap, setCap] = useState<Cap>("text");
    const [selected, setSelected] = useState<Record<Cap, string | undefined>>({ text: undefined, image: undefined, video: undefined, audio: undefined });
    const [prompt, setPrompt] = useState("");
    const [size, setSize] = useState<string>("1024x1024");
    const [seconds, setSeconds] = useState<string>("4");
    const [stream, setStream] = useState(true);
    const [running, setRunning] = useState(false);
    const [attempts, setAttempts] = useState<Attempt[]>([]);
    const abortRef = useRef<AbortController | null>(null);

    const refresh = useCallback(() => {
        setLoading(true);
        api.exposedModels()
            .then((value) => {
                setModels(value.data);
                // 每个能力默认选第一个可用模型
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
        // 切到没有模型的能力时自动落到第一个有模型的能力
        if (caps.length && !caps.includes(cap)) setCap(caps[0] as Cap);
    }, [caps, cap]);

    const pushAttempt = (attempt: Attempt) => setAttempts((list) => [attempt, ...list].slice(0, 30));
    const patchAttempt = (key: string, patch: Partial<Attempt>) =>
        setAttempts((list) => list.map((item) => (item.key === key ? { ...item, ...patch } : item)));

    const runText = async (model: string, key: string, started: number) => {
        const controller = new AbortController();
        abortRef.current = controller;
        const response = await fetch("/v1/chat/completions", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], stream }),
            signal: controller.signal,
        });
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
            patchAttempt(key, { ok: true, status: response.status, ms: Date.now() - started, text, raw: body.slice(0, 8000), channel: decodeURIComponent(response.headers.get("x-channel") ?? ""), taskId: response.headers.get("x-task-id") ?? undefined });
            return;
        }
        // 流式：逐块解析 SSE，把 content 增量拼起来
        const reader = response.body?.getReader();
        if (!reader) { patchAttempt(key, { ok: false, status: 502, ms: Date.now() - started, error: "响应没有 body" }); return; }
        const decoder = new TextDecoder();
        let buffer = "";
        let text = "";
        let status = response.status;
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
                } catch { /* 非 JSON 行（keep-alive 等）跳过 */ }
            }
        }
        patchAttempt(key, { ok: true, status, streaming: false, text, ms: Date.now() - started, channel: decodeURIComponent(response.headers.get("x-channel") ?? "") || undefined, taskId: response.headers.get("x-task-id") ?? undefined });
    };

    const runImage = async (model: string, key: string, started: number) => {
        const response = await fetch("/v1/images/generations", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ model, prompt, ...(size === "auto" ? {} : { size }) }),
        });
        const body = await response.text();
        if (!response.ok) {
            patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: body.slice(0, 400), raw: body.slice(0, 4000) });
            return;
        }
        let urls: string[] = [];
        try {
            urls = ((JSON.parse(body) as { data?: Array<{ url?: string }> }).data ?? []).map((item) => item.url ?? "").filter(Boolean);
        } catch { /* 非 JSON */ }
        patchAttempt(key, { ok: true, status: response.status, ms: Date.now() - started, mediaUrls: urls, raw: body.slice(0, 8000) });
    };

    const runVideo = async (model: string, key: string, started: number) => {
        const response = await fetch("/v1/videos", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ model, prompt, seconds }),
        });
        const body = await response.text();
        if (!response.ok) {
            patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: body.slice(0, 400), raw: body.slice(0, 4000) });
            return;
        }
        const taskId = (JSON.parse(body) as { id?: string }).id ?? "";
        patchAttempt(key, { ok: true, status: response.status, taskId, raw: body.slice(0, 4000), text: "任务已提交，等待出片…" });
        // 轮询到终态：OpenAI 词表 completed / failed
        for (let round = 0; round < 300; round += 1) {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            const detailResponse = await fetch(`/v1/videos/${encodeURIComponent(taskId)}`, { headers: authHeaders() });
            const detail = await detailResponse.json() as { status?: string; progress?: number; urls?: string[]; error?: { message?: string } };
            patchAttempt(key, { text: `任务 ${detail.status} ${Math.round((detail.progress ?? 0) * 100)}%` });
            if (detail.status === "completed") {
                patchAttempt(key, { mediaUrls: detail.urls ?? [], text: undefined, ms: Date.now() - started });
                return;
            }
            if (detail.status === "failed") {
                patchAttempt(key, { ok: false, error: detail.error?.message ?? "生成失败", ms: Date.now() - started });
                return;
            }
        }
        patchAttempt(key, { ok: false, error: "等待超时（10 分钟）" });
    };

    const runAudio = async (model: string, key: string, started: number) => {
        const response = await fetch("/v1/audio/speech", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ model, input: prompt }),
        });
        if (!response.ok) {
            const body = await response.text();
            patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: body.slice(0, 400) });
            return;
        }
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        patchAttempt(key, { ok: true, status: response.status, ms: Date.now() - started, mediaUrls: [url], raw: `audio/${blob.type.split("/")[1] ?? "wav"} · ${(blob.size / 1024).toFixed(1)} KB` });
    };

    const submit = () => {
        if (!activeModel) { message.warning("先选一个模型"); return; }
        if (!prompt.trim()) { message.warning("写点内容再发"); return; }
        const key = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const started = Date.now();
        const attempt: Attempt = { key, at: new Date().toISOString(), cap, model: activeModel, prompt: prompt.trim(), ms: 0, status: 0, ok: true, streaming: cap === "text" && stream };
        pushAttempt(attempt);
        setRunning(true);
        const runner = cap === "text" ? runText : cap === "image" ? runImage : cap === "video" ? runVideo : runAudio;
        runner(activeModel, key, started)
            .catch((error: Error) => patchAttempt(key, { ok: false, error: error.message }))
            .finally(() => setRunning(false));
    };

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
                        {cap === "image" ? (
                            <Select
                                size="small"
                                value={size}
                                style={{ width: 150 }}
                                onChange={setSize}
                                options={[
                                    { value: "1024x1024", label: "1:1 1024" },
                                    { value: "1792x1024", label: "16:9 1024" },
                                    { value: "1024x1792", label: "9:16 1024" },
                                    { value: "auto", label: "跟随模型默认" },
                                ]}
                            />
                        ) : null}
                        {cap === "video" ? (
                            <Space size={6}>
                                <Typography.Text style={{ fontSize: 12 }}>时长</Typography.Text>
                                <Input size="small" style={{ width: 64 }} value={seconds} onChange={(event) => setSeconds(event.target.value)} />
                                <Typography.Text type="secondary" style={{ fontSize: 11 }}>秒</Typography.Text>
                            </Space>
                        ) : null}
                        <Tooltip title="Ctrl / ⌘ + Enter">
                            <Button type="primary" size="small" loading={running} onClick={submit} disabled={!caps.length}>发送</Button>
                        </Tooltip>
                        <Button size="small" onClick={() => setPrompt(EXAMPLE[cap])}>填示例</Button>
                        <Button size="small" onClick={() => { abortRef.current?.abort(); setRunning(false); }} disabled={!running}>中断</Button>
                        <Button size="small" onClick={() => setAttempts([])} disabled={!attempts.length}>清空结果</Button>
                    </Space>
                    <Input.TextArea
                        value={prompt}
                        onChange={(event) => setPrompt(event.target.value)}
                        placeholder={`试试 ${CAP_LABEL[cap]}模型…`}
                        autoSize={{ minRows: 2, maxRows: 6 }}
                        onKeyDown={(event) => {
                            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
                        }}
                    />
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                        走的就是客户端那条链路：<Typography.Text code>{cap === "text" ? "POST /v1/chat/completions" : cap === "image" ? "POST /v1/images/generations" : cap === "video" ? "POST /v1/videos" : "POST /v1/audio/speech"}</Typography.Text>
                        。「调试」页打开 mock 时这里是假产物，几秒就回来。
                    </Typography.Text>
                </Space>
            </Card>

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
                        {attempt.raw ? (
                            <Collapse
                                size="small"
                                ghost
                                items={[{ key: "raw", label: <Typography.Text type="secondary" style={{ fontSize: 11 }}>原始响应</Typography.Text>, children: <Typography.Paragraph style={{ fontSize: 11, whiteSpace: "pre-wrap", marginBottom: 0, maxHeight: 220, overflow: "auto" }}>{attempt.raw}</Typography.Paragraph> }]}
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
