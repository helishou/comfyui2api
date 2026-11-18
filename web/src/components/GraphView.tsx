import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Empty, Space, Typography } from "antd";
import { MinusOutlined, PlusOutlined, ExpandOutlined } from "@ant-design/icons";

type RawNode = { id?: number | string; type?: string; title?: string; pos?: [number, number]; size?: [number, number]; class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } };
type CanvasNode = { id: string; title: string; type: string; x: number; y: number; w: number; h: number; field: boolean; output: boolean };
type CanvasLink = { from: string; to: string };

/**
 * 只读但可交互的节点图：滚轮缩放、拖拽平移、点击选中（选中后上层开字段面板）。
 * UI 格式用节点自带 pos/size；API 格式没有坐标，按依赖深度分列。
 */
export function GraphView({
    workflow,
    fieldNodes,
    outputNodes,
    onSelect,
    activeId,
}: {
    workflow: unknown;
    fieldNodes: string[];
    outputNodes: string[];
    onSelect?: (nodeId: string) => void;
    activeId?: string | null;
}) {
    const graph = useMemo(() => normalize(workflow, fieldNodes, outputNodes), [workflow, fieldNodes, outputNodes]);
    const [view, setView] = useState({ scale: 0.85, tx: 0, ty: 0 });
    const drag = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
    const holder = useRef<HTMLDivElement | null>(null);

    const bounds = useMemo(() => {
        if (!graph.nodes.length) return { width: 800, height: 400 };
        const width = Math.max(...graph.nodes.map((node) => node.x + node.w)) + 120;
        const height = Math.max(...graph.nodes.map((node) => node.y + node.h)) + 100;
        return { width, height };
    }, [graph.nodes]);

    const fit = useCallback(() => {
        const element = holder.current;
        if (!element) return;
        // 以宽度为准做适配，纵向靠拖拽看；塞进 560 高会把字缩到看不清
        const scale = Math.min(element.clientWidth / bounds.width, 1);
        setView({ scale: Math.min(1, Math.max(0.35, scale * 0.95)), tx: 16, ty: 16 });
    }, [bounds]);

    useEffect(() => {
        fit();
    }, [fit]);

    /**
     * 选中节点后把它平移到视图中心，而不是重新 fit（重新 fit 会因右侧面板出现导致容器变窄、
     * 缩放突变，看起来像"被拉远"）。只在 activeId 变化时平移，不动 scale。
     */
    const graphRef = useRef(graph);
    graphRef.current = graph;
    useEffect(() => {
        if (!activeId) return;
        const node = graphRef.current.nodes.find((item) => item.id === activeId);
        const element = holder.current;
        if (!node || !element) return;
        setView((current) => ({
            ...current,
            tx: element.clientWidth / 2 - (node.x + node.w / 2) * current.scale,
            ty: Math.min(60, element.clientHeight / 2 - (node.y + node.h / 2) * current.scale),
        }));
    }, [activeId]);

    useEffect(() => {
        const element = holder.current;
        if (!element) return;
        const onWheel = (event: WheelEvent) => {
            event.preventDefault();
            setView((current) => {
                const next = Math.min(2.5, Math.max(0.2, current.scale * (event.deltaY < 0 ? 1.1 : 0.9)));
                const rect = element.getBoundingClientRect();
                const px = event.clientX - rect.left;
                const py = event.clientY - rect.top;
                // 以光标为锚点缩放
                const k = next / current.scale;
                return { scale: next, tx: px - k * (px - current.tx), ty: py - k * (py - current.ty) };
            });
        };
        element.addEventListener("wheel", onWheel, { passive: false });
        return () => element.removeEventListener("wheel", onWheel);
    }, []);

    if (!graph.nodes.length) return <Empty description="这个工作流没有可画的节点" />;

    return (
        <div>
            <Space size={6} style={{ marginBottom: 6 }} wrap>
                <Button size="small" icon={<PlusOutlined />} onClick={() => setView((current) => ({ ...current, scale: Math.min(2.5, current.scale * 1.2) }))} />
                <Button size="small" icon={<MinusOutlined />} onClick={() => setView((current) => ({ ...current, scale: Math.max(0.2, current.scale / 1.2) }))} />
                <Button size="small" icon={<ExpandOutlined />} onClick={fit}>
                    适应窗口
                </Button>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {Math.round(view.scale * 100)}% · 滚轮缩放 / 拖拽平移{onSelect ? " · 点节点配字段" : ""}
                </Typography.Text>
            </Space>
            <div
                ref={holder}
                style={{ overflow: "hidden", border: "1px solid #2a2f3a", borderRadius: 8, background: "#0d0f13", height: 560, cursor: "grab" }}
                onMouseDown={(event) => {
                    drag.current = { x: event.clientX, y: event.clientY, tx: view.tx, ty: view.ty };
                }}
                onMouseMove={(event) => {
                    if (!drag.current) return;
                    const { x, y, tx, ty } = drag.current;
                    setView((current) => ({ ...current, tx: tx + (event.clientX - x), ty: ty + (event.clientY - y) }));
                }}
                onMouseUp={() => {
                    drag.current = null;
                }}
                onMouseLeave={() => {
                    drag.current = null;
                }}
            >
                <svg width="100%" height="100%" style={{ display: "block" }}>
                    <g transform={`translate(${view.tx},${view.ty}) scale(${view.scale})`}>
                        {graph.links.map((link, index) => {
                            const from = graph.nodes.find((node) => node.id === link.from);
                            const to = graph.nodes.find((node) => node.id === link.to);
                            if (!from || !to) return null;
                            const x1 = from.x + from.w;
                            const y1 = from.y + from.h / 2;
                            const x2 = to.x;
                            const y2 = to.y + to.h / 2;
                            const mid = Math.max(28, Math.abs(x2 - x1) / 2);
                            return <path key={`${link.from}-${link.to}-${index}`} d={`M ${x1} ${y1} C ${x1 + mid} ${y1}, ${x2 - mid} ${y2}, ${x2} ${y2}`} fill="none" stroke="#3a4657" strokeWidth={1.5} />;
                        })}
                        {graph.nodes.map((node) => (
                            <g
                                key={node.id}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    onSelect?.(node.id);
                                }}
                                style={{ cursor: onSelect ? "pointer" : "default" }}
                            >
                                <rect
                                    x={node.x}
                                    y={node.y}
                                    width={node.w}
                                    height={node.h}
                                    rx={6}
                                    fill={node.output ? "#16241c" : "#181b22"}
                                    stroke={activeId === node.id ? "#ffffff" : node.field ? "#5aa9ff" : node.output ? "#43c383" : "#2a2f3a"}
                                    strokeWidth={activeId === node.id ? 2.5 : 1.5}
                                />
                                <text x={node.x + 8} y={node.y + 16} fill="#e6e9ef" fontSize={11}>
                                    {truncate(node.title, 20)}
                                </text>
                                <text x={node.x + 8} y={node.y + 30} fill="#8d95a5" fontSize={9}>
                                    #{node.id} · {truncate(node.type, 22)}
                                </text>
                                {node.field ? <circle cx={node.x + node.w - 10} cy={node.y + 10} r={4} fill="#5aa9ff" /> : null}
                            </g>
                        ))}
                    </g>
                </svg>
            </div>
            <div style={{ paddingTop: 4 }}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    <span style={{ color: "#5aa9ff" }}>■</span> 配了字段 &nbsp; <span style={{ color: "#43c383" }}>■</span> 输出节点 &nbsp; 共 {graph.nodes.length} 节点 / {graph.links.length} 连线
                </Typography.Text>
            </div>
        </div>
    );
}

function truncate(text: string, max: number) {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function normalize(workflow: unknown, fieldNodes: string[], outputNodes: string[]): { nodes: CanvasNode[]; links: CanvasLink[] } {
    const raw = workflow as { nodes?: RawNode[]; links?: Array<{ origin_id?: number | string; target_id?: number | string }> } | null;
    const fieldSet = new Set(fieldNodes.map(String));
    const outputSet = new Set(outputNodes.map(String));

    if (Array.isArray(raw?.nodes)) {
        const nodes: CanvasNode[] = raw.nodes.map((node, index) => {
            const id = String(node.id ?? index);
            const pos = node.pos ?? [40 + (index % 4) * 300, 40 + Math.floor(index / 4) * 160];
            const size = node.size ?? [260, 60];
            return {
                id,
                title: node.title || (node.type ?? "").split("/").pop() || id,
                type: node.type ?? "",
                x: pos[0],
                y: pos[1],
                w: Array.isArray(size) ? size[0] || 260 : 260,
                h: Array.isArray(size) ? size[1] || 60 : 60,
                field: fieldSet.has(id),
                output: outputSet.has(id),
            };
        });
        const links: CanvasLink[] = (raw.links ?? []).map((link) => ({ from: String(link.origin_id ?? ""), to: String(link.target_id ?? "") })).filter((link) => link.from && link.to);
        return { nodes, links };
    }

    const apiGraph = (raw ?? {}) as Record<string, RawNode>;
    const ids = Object.keys(apiGraph);
    if (!ids.length) return { nodes: [], links: [] };
    const depthCache = new Map<string, number>();
    const depthOf = (id: string, seen = new Set<string>()): number => {
        if (depthCache.has(id)) return depthCache.get(id) as number;
        if (seen.has(id)) return 0;
        seen.add(id);
        let depth = 0;
        for (const value of Object.values((apiGraph[id]?.inputs ?? {}) as Record<string, unknown>)) {
            if (Array.isArray(value) && typeof value[0] === "string" && apiGraph[String(value[0])]) depth = Math.max(depth, depthOf(String(value[0]), seen) + 1);
        }
        depthCache.set(id, depth);
        return depth;
    };
    const columns = new Map<number, number>();
    const nodes: CanvasNode[] = ids.map((id) => {
        const node = apiGraph[id];
        const depth = depthOf(id);
        const row = columns.get(depth) ?? 0;
        columns.set(depth, row + 1);
        return {
            id,
            title: node._meta?.title || node.class_type || id,
            type: String(node.class_type ?? ""),
            x: 40 + depth * 300,
            y: 40 + row * 90,
            w: 240,
            h: 56,
            field: fieldSet.has(id),
            output: outputSet.has(id),
        };
    });
    const links: CanvasLink[] = [];
    for (const id of ids) {
        for (const value of Object.values((apiGraph[id]?.inputs ?? {}) as Record<string, unknown>)) {
            if (Array.isArray(value) && typeof value[0] === "string" && apiGraph[String(value[0])]) links.push({ from: String(value[0]), to: id });
        }
    }
    return { nodes, links };
}
