import { useEffect, useRef } from "react";
import { Button, Card, Progress, Tag, Typography } from "antd";
import { CheckCircleOutlined, CloseCircleOutlined, LoadingOutlined } from "@ant-design/icons";

export type OperationEvent = {
    label: string;
    message?: string;
    at: number;
    tone?: "info" | "success" | "error";
};

type Props = {
    open: boolean;
    title: string;
    subtitle?: string;
    status: "running" | "success" | "error";
    percent?: number | null;
    events: OperationEvent[];
    elapsedMs: number;
    onClose: () => void;
};

function clock(at: number) {
    return new Date(at).toLocaleTimeString("zh-CN", { hour12: false });
}

/** 仿 chatgpt2api 的 OperationProgressDrawer：长任务右下角给进度与事件时间线，不阻塞页面。 */
export function OperationProgress({ open, title, subtitle, status, percent, events, elapsedMs, onClose }: Props) {
    const listRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const node = listRef.current;
        if (node) node.scrollTop = node.scrollHeight;
    }, [events.length]);

    if (!open) return null;
    const running = status === "running";
    const toneColor = status === "error" ? "#ff4d4f" : status === "success" ? "#52c41a" : "#1677ff";

    return (
        <Card
            className="operation-progress"
            size="small"
            title={
                <span className="operation-progress__title">
                    {running ? <LoadingOutlined /> : status === "success" ? <CheckCircleOutlined style={{ color: toneColor }} /> : <CloseCircleOutlined style={{ color: toneColor }} />}
                    <span>{title}</span>
                    <Tag color={status === "error" ? "error" : status === "success" ? "success" : "processing"}>
                        {running ? "进行中" : status === "success" ? "已完成" : "失败"}
                    </Tag>
                </span>
            }
            extra={<Button type="text" size="small" onClick={onClose} disabled={running} title={running ? "任务运行中" : "关闭"}>关闭</Button>}
        >
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                {subtitle ?? "任务记录会实时更新"} · 已用时 {(elapsedMs / 1000).toFixed(1)}s
            </Typography.Text>
            <div style={{ marginTop: 8 }}>
                <Progress
                    percent={percent ?? 0}
                    showInfo={percent !== undefined}
                    status={status === "error" ? "exception" : status === "success" ? "success" : "active"}
                    strokeColor={toneColor}
                    size="small"
                />
            </div>
            <div className="operation-progress__events" ref={listRef} aria-live="polite">
                {events.length ? events.map((event, index) => (
                    <div className="operation-progress__event" key={`${event.at}-${index}`}>
                        <span className={`operation-progress__dot operation-progress__dot--${event.tone ?? "info"}`} />
                        <div style={{ minWidth: 0, flex: 1 }}>
                            <div className="operation-progress__event-head">
                                <strong>{event.label}</strong>
                                <time>{clock(event.at)}</time>
                            </div>
                            {event.message ? <div className="operation-progress__event-msg">{event.message}</div> : null}
                        </div>
                    </div>
                )) : <Typography.Text type="secondary" style={{ fontSize: 12 }}>等待任务记录…</Typography.Text>}
            </div>
        </Card>
    );
}
