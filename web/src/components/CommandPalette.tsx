import { useEffect, useMemo, useState } from "react";
import { Empty, Input, List, Modal, Space, Spin, Tag, Typography } from "antd";
import { SearchOutlined } from "@ant-design/icons";
import { useNavigate } from "react-router-dom";

import { api } from "../api";
import { runDetailPath } from "../lib/task-views";

type Hit = { key: string; type: string; label: string; sub?: string; path: string };

function listOf(value: unknown): any[] {
    if (Array.isArray(value)) return value;
    if (value && typeof value === "object" && Array.isArray((value as any).data)) return (value as any).data;
    return [];
}

export function CommandPalette({
    open,
    onClose,
    routes,
}: {
    open: boolean;
    onClose: () => void;
    routes: Array<{ key: string; path: string; label: string }>;
}) {
    const navigate = useNavigate();
    const [query, setQuery] = useState("");
    const [hits, setHits] = useState<Hit[]>([]);
    const [loading, setLoading] = useState(false);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        if (!open) return;
        let alive = true;
        setLoading(true);
        setFailed(false);
        setQuery("");
        Promise.allSettled([
            api.workflows(),
            api.models(),
            api.runs({ limit: 50 }),
            api.textChannels(),
        ]).then((results) => {
            if (!alive) return;
            setFailed(results.some((item) => item.status === "rejected"));
            const [workflows, models, runs, channels] = results.map((item) =>
                item.status === "fulfilled" ? listOf(item.value) : [],
            );
            const all: Hit[] = [
                ...routes.map((route) => ({ key: `nav:${route.key}`, type: "页面", label: route.label, sub: route.path, path: route.path })),
                ...workflows.map((row) => ({
                    key: `wf:${row.name}`,
                    type: "工作流",
                    label: row.title || row.name,
                    sub: row.name,
                    path: `/w/${encodeURIComponent(row.name)}`,
                })),
                ...models.map((row) => ({ key: `model:${row.id}`, type: "模型", label: row.title || row.name || row.id, sub: row.capability ?? row.id, path: "/models" })),
                ...runs.map((row) => ({
                    key: `run:${row.id}`, type: "任务", label: row.model || row.workflow || row.prompt || row.id,
                    sub: [row.status, row.taskId || row.logId, row.prompt].filter(Boolean).join(" · "),
                    path: runDetailPath(row.id),
                })),
                ...channels.map((row) => ({ key: `channel:${row.id}`, type: "渠道", label: row.name || row.id, sub: row.baseUrl ?? "", path: "/text" })),
            ];
            setHits(all);
            setLoading(false);
        });
        return () => {
            alive = false;
        };
    }, [open, routes]);

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return hits.slice(0, 30);
        return hits
            .filter((hit) => `${hit.label} ${hit.sub ?? ""} ${hit.type}`.toLowerCase().includes(q))
            .slice(0, 30);
    }, [hits, query]);

    const go = (hit: Hit) => {
        navigate(hit.path);
        onClose();
    };

    return (
        <Modal open={open} onCancel={onClose} footer={null} title={null} width={640} destroyOnClose>
            <Space direction="vertical" size={10} style={{ width: "100%" }}>
                <Input
                    autoFocus
                    size="large"
                    prefix={<SearchOutlined />}
                    placeholder="搜索工作流、模型、任务记录、渠道…（Esc 关闭）"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === "Enter" && filtered[0]) go(filtered[0]);
                        if (event.key === "Escape") onClose();
                    }}
                />
                {failed ? <Typography.Text type="warning" style={{ fontSize: 12 }}>部分数据源加载失败，结果可能不完整</Typography.Text> : null}
                {loading ? (
                    <div style={{ textAlign: "center", padding: 24 }}><Spin /></div>
                ) : filtered.length ? (
                    <List
                        size="small"
                        dataSource={filtered}
                        style={{ maxHeight: 420, overflow: "auto" }}
                        renderItem={(hit) => (
                            <List.Item key={hit.key} onClick={() => go(hit)} style={{ cursor: "pointer" }}>
                                <Space size={8} wrap>
                                    <Tag color="purple" style={{ marginInlineEnd: 0 }}>{hit.type}</Tag>
                                    <Typography.Text>{hit.label}</Typography.Text>
                                    {hit.sub ? <Typography.Text type="secondary" style={{ fontSize: 11 }}>{hit.sub}</Typography.Text> : null}
                                </Space>
                            </List.Item>
                        )}
                    />
                ) : (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query ? "没有匹配结果" : "暂无可搜索内容"} />
                )}
            </Space>
        </Modal>
    );
}
