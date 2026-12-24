import { Alert, Card, Collapse, Empty, Space, Spin, Tag, Typography } from "antd";

import { Link } from "react-router-dom";
import { JsonBlock } from "../lib/prompt-display";
import { mediaUrl } from "../api";
import { TelaRunPreview } from "./TelaRunPreview";

export type Cap = "text" | "image" | "video" | "audio";

export type Attempt = {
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
    taskLink?: string;
    telaPreviewTaskId?: string;
    posterUrl?: string;
    channel?: string;
    raw?: string;
    error?: string;
    streaming?: boolean;
    request?: string;
    refCount?: number;
};

const toSeconds = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);

export function AttemptCard({ attempt, capLabel, capColor }: { attempt: Attempt; capLabel: string; capColor: string }) {
    return (
        <Card
            size="small"
            title={
                <Space size={8} wrap>
                    <Tag color={capColor} style={{ marginInlineEnd: 0 }}>{capLabel}</Tag>
                    <Typography.Text style={{ fontSize: 12 }}>{attempt.model}</Typography.Text>
                    {(() => {
                        const pending = attempt.status === 0 && !attempt.error && !attempt.mediaUrls?.length && !attempt.text;
                        if (pending) return <Tag color="processing" style={{ marginInlineEnd: 0 }}>等待响应</Tag>;
                        if (attempt.streaming) return <Tag color="processing" style={{ marginInlineEnd: 0 }}>streaming</Tag>;
                        return <Tag color={attempt.ok ? "success" : "error"} style={{ marginInlineEnd: 0 }}>{attempt.ok ? "OK" : `失败 ${attempt.status || ""}`}</Tag>;
                    })()}
                    {attempt.ms > 0 ? <Typography.Text type="secondary" style={{ fontSize: 11 }}>{toSeconds(attempt.ms)}</Typography.Text> : null}
                    {attempt.channel ? <Tag style={{ marginInlineEnd: 0 }}>{attempt.channel}</Tag> : null}
                    {attempt.refCount ? <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>参考 {attempt.refCount}</Tag> : null}
                    {attempt.taskId ? <Typography.Text type="secondary" copyable={{ text: attempt.taskId }} style={{ fontSize: 11 }}>{attempt.taskId.slice(0, 8)}…</Typography.Text> : null}
                </Space>
            }
        >
            <Space direction="vertical" size={8} style={{ width: "100%" }}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis={{ tooltip: attempt.prompt }}>{attempt.prompt}</Typography.Text>
                {attempt.taskLink && <Link to={attempt.taskLink}>查看任务详情</Link>}
                {attempt.error ? <Alert type="error" showIcon message={attempt.error} /> : null}
                {attempt.telaPreviewTaskId && !attempt.error && !attempt.mediaUrls?.length &&
                    <TelaRunPreview taskId={attempt.telaPreviewTaskId} auto />}
                {attempt.text ? (
                    <Typography.Paragraph style={{ whiteSpace: "pre-wrap", marginBottom: 0, fontSize: 13 }}>
                        {attempt.text}{attempt.streaming ? <Spin size="small" style={{ marginLeft: 8 }} /> : null}
                    </Typography.Paragraph>
                ) : null}
                {attempt.mediaUrls?.length ? (
                    <Space size={8} wrap>
                        {attempt.mediaUrls.map((url) => (
                            attempt.cap === "image"
                                ? <img key={url} src={mediaUrl(url)} alt="产物" style={{ maxWidth: 320, borderRadius: 6, border: "1px solid var(--ant-color-border)" }} />
                                : attempt.cap === "video"
                                    ? <video key={url} src={mediaUrl(url)} poster={attempt.posterUrl ? mediaUrl(attempt.posterUrl) : undefined} controls preload="metadata" style={{ width: 320, maxWidth: "100%", borderRadius: 6 }} />
                                    : <audio key={url} src={mediaUrl(url)} controls style={{ width: 320 }} />
                        ))}
                    </Space>
                ) : null}
                {attempt.request || attempt.raw ? (
                    <Collapse
                        size="small"
                        ghost
                        items={[
                            ...(attempt.request ? [{ key: "req", label: <Typography.Text type="secondary" style={{ fontSize: 11 }}>请求体</Typography.Text>, children: <JsonBlock value={attempt.request} label="" maxHeight={200} /> }] : []),
                            ...(attempt.raw ? [{ key: "raw", label: <Typography.Text type="secondary" style={{ fontSize: 11 }}>原始响应</Typography.Text>, children: <JsonBlock value={attempt.raw} label="" maxHeight={220} /> }] : []),
                        ]}
                    />
                ) : null}
            </Space>
        </Card>
    );
}
