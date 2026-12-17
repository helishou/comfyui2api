import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { App as AntApp, Button, Empty, Input, InputNumber, Modal, Select, Space, Switch, Tag, Tooltip, Typography } from "antd";
import { DeleteOutlined, ExpandOutlined, MinusOutlined, PlusOutlined, RedoOutlined, SaveOutlined, SearchOutlined, UndoOutlined } from "@ant-design/icons";

import { api, type GraphNodeValueInput } from "../api";
import { readFieldOptions } from "../../../src/workflows/field-options";
import { GraphMinimap } from "./GraphMinimap";

type RawNode = { id?: number | string; type?: string; title?: string; pos?: [number, number]; size?: [number, number]; class_type?: string; inputs?: Record<string, unknown> | Array<Record<string, unknown>>; widgets_values?: unknown; widgets_values_named?: Record<string, unknown>; _meta?: { title?: string } };
type CanvasNode = { id: string; title: string; type: string; x: number; y: number; w: number; h: number; field: boolean; output: boolean };
type CanvasLink = { from: string; to: string; inputName: string; key: string };
type Box = { x: number; y: number; w: number; h: number };

const MINI_COLOR = { field: "#5aa9ff", output: "#43c383", normal: "#6b7686" };

/**
 * 可交互节点图：滚轮缩放、拖拽/框选、点节点配字段；借鉴本地无限画布的交互体验。
 * 坐标/尺寸存旁挂 .layout.json；节点上的标量 widget 值可直接改并写回 workflow（PUT node-value），
 * 连线增删走 graph-links。各输入控件 mousedown 必须 stopPropagation，避免触发节点拖拽/画布缩放。
 */
export function GraphView({
    workflow,
    fieldNodes,
    outputNodes,
    onSelect,
    activeId,
    workflowName,
    onGraphChanged,
}: {
    workflow: unknown;
    fieldNodes: string[];
    outputNodes: string[];
    onSelect?: (nodeId: string) => void;
    activeId?: string | null;
    workflowName?: string;
    onGraphChanged?: () => void;
}) {
    const { message, modal } = AntApp.useApp();
    const base = useMemo(() => normalize(workflow, fieldNodes, outputNodes), [workflow, fieldNodes, outputNodes]);
    const [boxes, setBoxes] = useState<Record<string, Box>>(() => Object.fromEntries(base.nodes.map((n) => [n.id, { x: n.x, y: n.y, w: n.w, h: n.h }])));
    const [linksState, setLinksState] = useState<Array<CanvasLink>>(() => base.links);
    const [view, setView] = useState({ scale: 0.85, tx: 16, ty: 16 });
    const [holderSize, setHolderSize] = useState({ width: 900, height: 560 });
    const [spaceDown, setSpaceDown] = useState(false);
    const [panning, setPanning] = useState(false);
    const [marquee, setMarquee] = useState<{ x: number; y: number; x2: number; y2: number } | null>(null);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
    const [selectedLink, setSelectedLink] = useState<string | null>(null);
    const [showGrid, setShowGrid] = useState(true);
    const [showMinimap, setShowMinimap] = useState(true);
    const [search, setSearch] = useState("");
    const [dirtyLayout, setDirtyLayout] = useState(false);
    const [savingLayout, setSavingLayout] = useState(false);
    const [editingLink, setEditingLink] = useState(false);
    const [linkForm, setLinkForm] = useState<{ from: string; to: string; inputName: string }>({ from: "", to: "", inputName: "" });
    const [linkableByNode, setLinkableByNode] = useState<Record<string, string[]>>({});
    const [undoStack, setUndoStack] = useState<Record<string, Box>[]>([]);
    const [redoStack, setRedoStack] = useState<Record<string, Box>[]>([]);
    /** 节点直改值：以服务端 node-values 为准，加载完前用本地 workflow 算的兜底；改值乐观更新、失败回滚。 */
    const localValues = useMemo(() => localNodeValues(workflow), [workflow]);
    const [serverValues, setServerValues] = useState<Record<string, GraphNodeValueInput[]> | null>(null);
    const [valueOverrides, setValueOverrides] = useState<Record<string, GraphNodeValueInput[]>>({});
    const [savingValueKey, setSavingValueKey] = useState<string | null>(null);
    const nodeValues = useMemo(() => {
        const merged: Record<string, GraphNodeValueInput[]> = { ...(serverValues ?? localValues) };
        for (const [id, list] of Object.entries(valueOverrides)) merged[id] = list;
        return merged;
    }, [serverValues, localValues, valueOverrides]);

    const loadNodeValues = useCallback(async () => {
        if (!workflowName) return;
        try {
            const res = await api.graphNodeValues(workflowName);
            setServerValues(res.values);
        } catch { /* 接口不可用时保留本地兜底 */ }
    }, [workflowName]);

    useEffect(() => { setServerValues(null); setValueOverrides({}); void loadNodeValues(); }, [loadNodeValues]);

    const commitNodeValue = useCallback(async (nodeId: string, input: GraphNodeValueInput, value: string | number | boolean) => {
        if (!workflowName) { message.warning("没有工作流名，无法保存节点值"); return; }
        if (Object.is(input.value, value)) return;
        const key = `${nodeId}:${input.name}`;
        const previous = nodeValues[nodeId] ?? [];
        const optimistic = previous.map((item) => (item.name === input.name ? { ...item, value } : item));
        setValueOverrides((current) => ({ ...current, [nodeId]: optimistic }));
        setSavingValueKey(key);
        try {
            const res = await api.editGraphNodeValue(workflowName, { nodeId, inputName: input.name, value });
            const fresh = (res.values ?? []).map((item) => {
                const prev = previous.find((entry) => entry.name === item.name);
                // PUT 回读不带 combo 选项：保留先前 GET 拿到的枚举与 kind，别把下拉降级成文本框。
                return prev?.options?.length
                    ? { ...item, kind: prev.kind, options: item.options ?? prev.options }
                    : { ...item, kind: item.kind ?? (item.name === input.name ? input.kind : prev?.kind) };
            });
            setValueOverrides((current) => ({ ...current, [nodeId]: fresh.length ? fresh : optimistic }));
            setServerValues((current) => (current ? { ...current, [nodeId]: fresh.length ? fresh : optimistic } : current));
            message.success(`已保存 ${nodeId}.${input.name}`);
            onGraphChanged?.();
        } catch (error) {
            setValueOverrides((current) => {
                const next = { ...current };
                if (previous.length) next[nodeId] = previous; else delete next[nodeId];
                return next;
            });
            message.error(`保存 ${nodeId}.${input.name} 失败：${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setSavingValueKey(null);
        }
    }, [workflowName, nodeValues, message, onGraphChanged]);

    const holder = useRef<HTMLDivElement | null>(null);
    const panState = useRef<{ active: boolean; x: number; y: number; tx: number; ty: number; moved: boolean } | null>(null);
    const nodeDrag = useRef<{ id: string; x: number; y: number; bx: number; by: number } | null>(null);
    const resizeDrag = useRef<{ id: string; corner: string; x: number; y: number; box: Box } | null>(null);
    const raf = useRef<number | null>(null);
    const pendingView = useRef<{ scale: number; tx: number; ty: number } | null>(null);

    const nodes = useMemo(() => base.nodes.map((n) => ({ ...n, ...(boxes[n.id] ?? {}) })), [base.nodes, boxes]);
    const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
    const bounds = useMemo(() => {
        if (!nodes.length) return { width: 800, height: 400 };
        return {
            width: Math.max(...nodes.map((n) => n.x + n.w)) + 120,
            height: Math.max(...nodes.map((n) => n.y + n.h)) + 100,
        };
    }, [nodes]);

    // ref 快照：避免拖拽改动 bounds/nodeById 时触发 fit / 居中 effect 把视图重置
    const boundsRef = useRef(bounds);
    boundsRef.current = bounds;
    const nodeByIdRef = useRef(nodeById);
    nodeByIdRef.current = nodeById;

    const applyView = useCallback((next: { scale: number; tx: number; ty: number }) => {
        pendingView.current = next;
        if (raf.current !== null) return;
        raf.current = requestAnimationFrame(() => {
            raf.current = null;
            if (pendingView.current) setView(pendingView.current);
        });
    }, []);

    useEffect(() => () => { if (raf.current !== null) cancelAnimationFrame(raf.current); }, []);

    const fit = useCallback(() => {
        const element = holder.current;
        if (!element) return;
        const b = boundsRef.current;
        const scale = Math.min(element.clientWidth / b.width, 1);
        setView({ scale: Math.min(1, Math.max(0.35, scale * 0.95)), tx: 16, ty: 16 });
    }, []);

    const centerOn = useCallback((nodeId: string) => {
        const node = nodeByIdRef.current.get(nodeId);
        const element = holder.current;
        if (!node || !element) return;
        setView((current) => ({
            ...current,
            tx: element.clientWidth / 2 - (node.x + node.w / 2) * current.scale,
            ty: Math.min(60, element.clientHeight / 2 - (node.y + node.h / 2) * current.scale),
        }));
    }, []);

    // workflow 换了才 fit；拖动节点/改尺寸不重置视图
    useEffect(() => { fit(); }, [workflowName, fit]);

    // 载入 layout sidecar（坐标覆盖内置深度布局）
    useEffect(() => {
        let alive = true;
        if (!workflowName) return;
        api.graphLayout(workflowName).then((res) => {
            if (!alive || !Object.keys(res.layout).length) return;
            setBoxes((current) => {
                const next = { ...current };
                for (const [id, box] of Object.entries(res.layout)) if (next[id]) next[id] = box;
                return next;
            });
        }).catch(() => undefined);
        return () => { alive = false; };
    }, [workflowName]);

    // activeId 变化时只平移、不重新 fit（skill 踩过的坑）
    useEffect(() => { if (activeId) centerOn(activeId); }, [activeId, centerOn]);

    // 容器尺寸（小地图视口矩形）
    useEffect(() => {
        const element = holder.current;
        if (!element) return;
        const measure = () => setHolderSize({ width: element.clientWidth, height: element.clientHeight });
        measure();
        const ro = new ResizeObserver(measure);
        ro.observe(element);
        return () => ro.disconnect();
    }, []);

    // 以光标为锚点缩放（保留既有正确行为）+ 忽略 antd portal
    useEffect(() => {
        const element = holder.current;
        if (!element) return;
        const onWheel = (e: WheelEvent) => {
            e.preventDefault();
            const target = e.target instanceof Element ? e.target : null;
            if (target?.closest('[data-canvas-no-zoom],.ant-select-dropdown,.ant-dropdown,.ant-popover,.ant-modal,.ant-tooltip')) return;
            setView((current) => {
                const next = Math.min(2.5, Math.max(0.2, current.scale * (e.deltaY < 0 ? 1.1 : 0.9)));
                const rect = element.getBoundingClientRect();
                const px = e.clientX - rect.left;
                const py = e.clientY - rect.top;
                const k = next / current.scale;
                return { scale: next, tx: px - k * (px - current.tx), ty: py - k * (py - current.ty) };
            });
        };
        element.addEventListener("wheel", onWheel, { passive: false });
        return () => element.removeEventListener("wheel", onWheel);
    }, []);

    const pushUndo = useCallback(() => {
        setUndoStack((stack) => [...stack.slice(-19), { ...boxes }]);
        setRedoStack([]);
    }, [boxes]);

    const undo = useCallback(() => {
        if (!undoStack.length) return;
        const prev = undoStack[undoStack.length - 1];
        setRedoStack((redo) => [...redo, { ...boxes }]);
        setBoxes(prev);
        setDirtyLayout(true);
        setUndoStack((stack) => stack.slice(0, -1));
    }, [undoStack, boxes]);

    const redo = useCallback(() => {
        if (!redoStack.length) return;
        const next = redoStack[redoStack.length - 1];
        setUndoStack((stack) => [...stack, { ...boxes }]);
        setBoxes(next);
        setDirtyLayout(true);
        setRedoStack((stack) => stack.slice(0, -1));
    }, [redoStack, boxes]);

    const toWorld = (clientX: number, clientY: number) => {
        const rect = holder.current?.getBoundingClientRect();
        if (!rect) return { x: 0, y: 0 };
        return { x: (clientX - rect.left - view.tx) / view.scale, y: (clientY - rect.top - view.ty) / view.scale };
    };

    const onBackgroundDown = (e: ReactMouseEvent) => {
        const target = e.target instanceof Element ? e.target : null;
        if (target?.closest('[data-node-id],[data-link-id],[data-canvas-no-zoom],.ant-select-dropdown,.ant-dropdown,.ant-popover')) return;
        const isLeft = e.button === 0;
        // 左键拖空白默认平移视图（无限画布习惯）；Shift+左键拖空白才框选多选；中键或空格+左键也可平移
        const panByDefaultLeft = isLeft && !spaceDown && !e.shiftKey;
        const shouldPan = e.button === 1 || (isLeft && spaceDown) || panByDefaultLeft;
        if (shouldPan) {
            e.preventDefault();
            setPanning(true);
            panState.current = { active: true, x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, moved: false };
            return;
        }
        if (!isLeft) return;
        // 余下走到这里的是 Shift+左键拖空白（空格+左键已在上面按平移处理）→ 框选
        const world = toWorld(e.clientX, e.clientY);
        setMarquee({ x: world.x, y: world.y, x2: world.x, y2: world.y });
        setSelectedLink(null);
        onSelect?.("");
    };

    const onMouseMove = (e: ReactMouseEvent) => {
        if (panState.current?.active) {
            const dx = e.clientX - panState.current.x;
            const dy = e.clientY - panState.current.y;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) panState.current.moved = true;
            applyView({ scale: view.scale, tx: panState.current.tx + dx, ty: panState.current.ty + dy });
            return;
        }
        if (nodeDrag.current) {
            const { id, x, y, bx, by } = nodeDrag.current;
            const dx = (e.clientX - x) / view.scale;
            const dy = (e.clientY - y) / view.scale;
            setBoxes((current) => ({ ...current, [id]: { ...current[id], x: bx + dx, y: by + dy } }));
            setDirtyLayout(true);
            return;
        }
        if (resizeDrag.current) {
            const { id, corner, x, y, box } = resizeDrag.current;
            const dx = (e.clientX - x) / view.scale;
            const dy = (e.clientY - y) / view.scale;
            const next = { ...box };
            if (corner.includes("right")) next.w = Math.max(120, box.w + dx);
            if (corner.includes("left")) { next.w = Math.max(120, box.w - dx); next.x = box.x + dx; }
            if (corner.includes("bottom")) next.h = Math.max(48, box.h + dy);
            if (corner.includes("top")) { next.h = Math.max(48, box.h - dy); next.y = box.y + dy; }
            setBoxes((current) => ({ ...current, [id]: next }));
            setDirtyLayout(true);
            return;
        }
        if (marquee) {
            const world = toWorld(e.clientX, e.clientY);
            setMarquee({ ...marquee, x2: world.x, y2: world.y });
        }
    };

    const onMouseUp = () => {
        if (panState.current?.active) {
            if (!panState.current.moved) {
                // 单击空白（未拖成平移）才取消选中并关闭右侧字段面板；真正拖动平移时保留面板，避免拖到一半布局跳变
                setSelectedIds(new Set());
                setSelectedLink(null);
                onSelect?.("");
            }
            panState.current = null;
            setPanning(false);
        }
        if (nodeDrag.current || resizeDrag.current) { nodeDrag.current = null; resizeDrag.current = null; }
        if (marquee) {
            const x1 = Math.min(marquee.x, marquee.x2), x2 = Math.max(marquee.x, marquee.x2);
            const y1 = Math.min(marquee.y, marquee.y2), y2 = Math.max(marquee.y, marquee.y2);
            if (x2 - x1 > 4 || y2 - y1 > 4) {
                setSelectedIds(new Set(nodes.filter((n) => n.x + n.w >= x1 && n.x <= x2 && n.y + n.h >= y1 && n.y <= y2).map((n) => n.id)));
            }
            setMarquee(null);
        }
    };

    const startNodeDrag = (e: ReactMouseEvent, node: CanvasNode) => {
        if (spaceDown) return;
        e.stopPropagation();
        if (e.button !== 0) return;
        pushUndo();
        onSelect?.(node.id);
        setSelectedLink(null);
        nodeDrag.current = { id: node.id, x: e.clientX, y: e.clientY, bx: node.x, by: node.y };
    };

    const saveLayout = async () => {
        if (!workflowName) { message.warning("没有工作流名，无法保存布局"); return; }
        setSavingLayout(true);
        try {
            await api.saveGraphLayout(workflowName, boxes);
            setDirtyLayout(false);
            message.success("节点位置/尺寸已保存（布局文件，不影响工作流执行）");
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setSavingLayout(false);
        }
    };

    const loadLinks = useCallback(async () => {
        if (!workflowName) return;
        try {
            const res = await api.graphLinks(workflowName);
            setLinksState(res.links.map((l) => ({ from: l.from, to: l.to, inputName: l.inputName, key: l.key })));
        } catch { /* 保留现有连线 */ }
    }, [workflowName]);

    useEffect(() => { void loadLinks(); }, [loadLinks]);

    const openLinkEditor = async () => {
        setEditingLink(true);
        setLinkForm({ from: activeId ?? "", to: "", inputName: "" });
        if (!workflowName) return;
        try {
            const detail = await api.workflow(workflowName);
            const wf = detail.workflow as Record<string, unknown>;
            const byNode: Record<string, string[]> = {};
            for (const node of base.nodes) byNode[node.id] = linkableInputsOf(wf, node.id);
            setLinkableByNode(byNode);
        } catch { /* 下拉留空 */ }
    };

    const submitLink = () => {
        if (!workflowName) return;
        if (!linkForm.from || !linkForm.to || !linkForm.inputName) { message.warning("请选择来源节点、目标节点和输入槽"); return; }
        modal.confirm({
            title: "确认新增工作流连线？",
            content: "连线属于执行语义，会写回工作流文件（已自动备份原文件）。改错可能导致生成失败。",
            okText: "确认写入",
            cancelText: "取消",
            onOk: async () => {
                try {
                    await api.editGraphLink(workflowName, { op: "add", ...linkForm });
                    message.success("连线已新增并保存");
                    setEditingLink(false);
                    await loadLinks();
                    onGraphChanged?.();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : String(error));
                }
            },
        });
    };

    const removeLink = useCallback(async (key: string) => {
        if (!workflowName) return;
        const link = linksState.find((l) => l.key === key);
        if (!link) return;
        modal.confirm({
            title: "确认删除这条连线？",
            content: `${link.from} → ${link.to}（${link.inputName}），会写回工作流文件并自动备份。`,
            okText: "确认删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    await api.editGraphLink(workflowName, { op: "remove", from: link.from, to: link.to, inputName: link.inputName });
                    message.success("连线已删除");
                    setSelectedLink(null);
                    await loadLinks();
                    onGraphChanged?.();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : String(error));
                }
            },
        });
    }, [workflowName, linksState, loadLinks, modal, message, onGraphChanged]);

    // 键盘：空格临时平移、Delete 删选中连线、Ctrl+Z/Y 撤销重做
    useEffect(() => {
        const typing = (t: EventTarget | null) => t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || (t instanceof Element && !!t.closest('[contenteditable="true"]'));
        const down = (e: KeyboardEvent) => {
            if (typing(e.target)) return;
            if (e.code === "Space") { e.preventDefault(); setSpaceDown(true); }
            if ((e.key === "Delete" || e.key === "Backspace") && selectedLink) { e.preventDefault(); void removeLink(selectedLink); }
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); }
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
        };
        const up = (e: KeyboardEvent) => { if (e.code === "Space") setSpaceDown(false); };
        const blur = () => { setSpaceDown(false); setPanning(false); panState.current = null; };
        window.addEventListener("keydown", down);
        window.addEventListener("keyup", up);
        window.addEventListener("blur", blur);
        return () => {
            window.removeEventListener("keydown", down);
            window.removeEventListener("keyup", up);
            window.removeEventListener("blur", blur);
        };
    }, [selectedLink, removeLink, undo, redo]);

    const highlight = useMemo(() => {
        const ids = new Set<string>();
        if (selectedLink) {
            const link = linksState.find((l) => l.key === selectedLink);
            if (link) { ids.add(link.from); ids.add(link.to); }
        }
        return ids;
    }, [selectedLink, linksState]);

    // 视口裁剪：只画与视口相交的连线；缩放很小时省掉文字
    const viewportWorld = useMemo(() => {
        const x = -view.tx / view.scale, y = -view.ty / view.scale;
        return { x1: x, y1: y, x2: x + holderSize.width / view.scale, y2: y + holderSize.height / view.scale };
    }, [view, holderSize]);
    const visibleLinks = useMemo(() => linksState.filter((link) => {
        const from = nodeById.get(link.from), to = nodeById.get(link.to);
        if (!from || !to) return false;
        const minX = Math.min(from.x, to.x), maxX = Math.max(from.x + from.w, to.x + to.w);
        const minY = Math.min(from.y, to.y), maxY = Math.max(from.y + from.h, to.y + to.h);
        return maxX >= viewportWorld.x1 && minX <= viewportWorld.x2 && maxY >= viewportWorld.y1 && minY <= viewportWorld.y2;
    }), [linksState, nodeById, viewportWorld]);
    const showText = view.scale >= 0.35;
    // 节点上的 widget 控件只在放大到一定程度时挂 HTML overlay（小倍率仍是纯 SVG，only showText 时下钻）
    const showControls = view.scale >= 0.55;

    const searchResults = useMemo(() => {
        const q = search.trim().toLowerCase();
        if (!q) return [];
        return nodes.filter((n) => n.id.toLowerCase().includes(q) || n.title.toLowerCase().includes(q) || n.type.toLowerCase().includes(q)).slice(0, 8);
    }, [search, nodes]);

    return (
        <div>
            <Space size={6} style={{ marginBottom: 6 }} wrap>
                <Tooltip title="放大"><Button size="small" icon={<PlusOutlined />} onClick={() => setView((c) => ({ ...c, scale: Math.min(2.5, c.scale * 1.2) }))} /></Tooltip>
                <Tooltip title="缩小"><Button size="small" icon={<MinusOutlined />} onClick={() => setView((c) => ({ ...c, scale: Math.max(0.2, c.scale / 1.2) }))} /></Tooltip>
                <Button size="small" icon={<ExpandOutlined />} onClick={fit}>适应窗口</Button>
                <Input
                    size="small" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜节点 id / 标题 / 类型"
                    prefix={<SearchOutlined />} style={{ width: 200 }}
                    onPressEnter={() => searchResults[0] && centerOn(searchResults[0].id)}
                />
                {searchResults.length ? (
                    <Select
                        size="small" placeholder="定位" style={{ width: 160 }} value={undefined}
                        onChange={(id) => { if (id) { centerOn(id); onSelect?.(id); setSearch(""); } }}
                        options={searchResults.map((n) => ({ value: n.id, label: `${n.id} · ${truncate(n.title, 12)}` }))}
                    />
                ) : null}
                <Button size="small" onClick={() => void openLinkEditor()}>加连线</Button>
                <Tooltip title="撤销移动/缩放（Ctrl+Z）"><Button size="small" icon={<UndoOutlined />} disabled={!undoStack.length} onClick={undo} /></Tooltip>
                <Tooltip title="重做（Ctrl+Y）"><Button size="small" icon={<RedoOutlined />} disabled={!redoStack.length} onClick={redo} /></Tooltip>
                <Button size="small" icon={<SaveOutlined />} type={dirtyLayout ? "primary" : "default"} loading={savingLayout} onClick={() => void saveLayout()}>保存布局</Button>
                <Button size="small" onClick={() => setShowGrid((v) => !v)}>{showGrid ? "隐藏网格" : "显示网格"}</Button>
                <Button size="small" onClick={() => setShowMinimap((v) => !v)}>{showMinimap ? "隐藏小地图" : "显示小地图"}</Button>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {Math.round(view.scale * 100)}% · 滚轮缩放 / 拖空白平移 / Shift+拖空白框选 / 拖节点移动 / 空格或中键平移
                </Typography.Text>
            </Space>

            <div
                ref={holder}
                style={{ position: "relative", overflow: "hidden", border: "1px solid #2a2f3a", borderRadius: 8, background: "#0d0f13", height: 560, cursor: panning ? "grabbing" : "grab" }}
                onMouseDown={onBackgroundDown}
                onMouseMove={onMouseMove}
                onMouseUp={onMouseUp}
                onMouseLeave={onMouseUp}
                onContextMenu={(e) => e.preventDefault()}
            >
                {showGrid ? <div style={{
                    position: "absolute", inset: 0, pointerEvents: "none", opacity: 0.4,
                    backgroundImage: "radial-gradient(circle, #2a2f3a 1px, transparent 1px)",
                    backgroundSize: `${48 * view.scale}px ${48 * view.scale}px`,
                    backgroundPosition: `${view.tx}px ${view.ty}px`,
                }} /> : null}
                <svg width="100%" height="100%" style={{ display: "block", position: "relative" }}>
                    <g transform={`translate(${view.tx},${view.ty}) scale(${view.scale})`}>
                        {visibleLinks.map((link) => {
                            const from = nodeById.get(link.from)!;
                            const to = nodeById.get(link.to)!;
                            const x1 = from.x + from.w, y1 = from.y + from.h / 2;
                            const x2 = to.x, y2 = to.y + to.h / 2;
                            const mid = Math.max(28, Math.abs(x2 - x1) / 2);
                            const d = `M ${x1} ${y1} C ${x1 + mid} ${y1}, ${x2 - mid} ${y2}, ${x2} ${y2}`;
                            const active = selectedLink === link.key;
                            const inChain = highlight.has(link.from) || highlight.has(link.to);
                            return (
                                <g key={link.key}>
                                    <path
                                        data-link-id={link.key} d={d} fill="none" stroke="transparent" strokeWidth={14}
                                        style={{ cursor: "pointer", pointerEvents: "stroke" }}
                                        onClick={(e) => { e.stopPropagation(); setSelectedLink(link.key); setSelectedIds(new Set()); }}
                                        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); void removeLink(link.key); }}
                                    />
                                    <path d={d} fill="none" stroke={active ? "#5aa9ff" : inChain ? "#4a86c9" : "#3a4657"}
                                        strokeWidth={active ? 3 : inChain ? 2.5 : 1.5}
                                        strokeDasharray={active ? "6,4" : undefined}
                                        style={{ pointerEvents: "none", filter: active ? "drop-shadow(0 0 6px #5aa9ff88)" : undefined }}
                                    />
                                </g>
                            );
                        })}
                        {marquee ? <rect x={Math.min(marquee.x, marquee.x2)} y={Math.min(marquee.y, marquee.y2)}
                            width={Math.abs(marquee.x2 - marquee.x)} height={Math.abs(marquee.y2 - marquee.y)}
                            fill="rgba(90,169,255,0.12)" stroke="#5aa9ff" strokeDasharray="4,3" /> : null}
                        {nodes.map((node) => {
                            const selected = selectedIds.has(node.id) || activeId === node.id;
                            const inChain = highlight.has(node.id);
                            const color = node.field ? MINI_COLOR.field : node.output ? MINI_COLOR.output : MINI_COLOR.normal;
                            return (
                                <g key={node.id} data-node-id={node.id} onMouseDown={(e) => startNodeDrag(e, node)}
                                    onClick={(e) => { e.stopPropagation(); onSelect?.(node.id); }}
                                    style={{ cursor: spaceDown ? "grab" : "pointer" }}>
                                    <rect x={node.x} y={node.y} width={node.w} height={node.h} rx={6}
                                        fill={node.output ? "#16241c" : "#181b22"}
                                        stroke={selected || inChain ? "#ffffff" : color} strokeWidth={selected ? 2.5 : inChain ? 2 : 1.5} />
                                    {showText ? <>
                                        <text x={node.x + 8} y={node.y + 16} fill="#e6e9ef" fontSize={11}>{truncate(node.title, 20)}</text>
                                        <text x={node.x + 8} y={node.y + 30} fill="#8d95a5" fontSize={9}>#{node.id} · {truncate(node.type, 22)}</text>
                                    </> : null}
                                    {node.field ? <circle cx={node.x + node.w - 10} cy={node.y + 10} r={4} fill={MINI_COLOR.field} /> : null}
                                    {selected ? (["top-left", "top-right", "bottom-left", "bottom-right"] as const).map((corner) => {
                                        const hx = corner.includes("left") ? node.x : node.x + node.w;
                                        const hy = corner.includes("top") ? node.y : node.y + node.h;
                                        return <circle key={corner} cx={hx} cy={hy} r={4} fill="#5aa9ff" stroke="#0d0f13" strokeWidth={1}
                                            style={{ cursor: `${corner}-resize` }}
                                            onMouseDown={(e) => {
                                                e.stopPropagation();
                                                pushUndo();
                                                resizeDrag.current = { id: node.id, corner, x: e.clientX, y: e.clientY, box: { x: node.x, y: node.y, w: node.w, h: node.h } };
                                            }} />;
                                    }) : null}
                                </g>
                            );
                        })}
                    </g>
                </svg>
                {showMinimap ? <GraphMinimap nodes={nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, w: n.w, h: n.h, color: n.field ? MINI_COLOR.field : n.output ? MINI_COLOR.output : MINI_COLOR.normal }))}
                    view={view} holderSize={holderSize} bounds={bounds}
                    onNavigate={(wx, wy) => setView((current) => ({ ...current, tx: holderSize.width / 2 - wx * current.scale, ty: holderSize.height / 2 - wy * current.scale }))} /> : null}
                {showControls ? nodes.map((node) => {
                    const inputs = nodeValues[node.id] ?? [];
                    if (!inputs.length) return null;
                    const left = view.tx + node.x * view.scale;
                    const top = view.ty + node.y * view.scale;
                    const width = node.w * view.scale;
                    return (
                        <div
                            key={`controls:${node.id}`}
                            data-node-controls={node.id}
                            data-canvas-no-zoom
                            style={{
                                position: "absolute", left, top: top + 34 * view.scale, width,
                                padding: "2px 6px 4px", boxSizing: "border-box",
                                display: "flex", flexDirection: "column", gap: 3,
                                pointerEvents: "auto",
                            }}
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={(e) => e.stopPropagation()}
                            onWheel={(e) => e.stopPropagation()}
                        >
                            {inputs.slice(0, 6).map((input) => (
                                <div key={input.name} style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
                                    <span
                                        title={input.name}
                                        style={{ color: "#9aa5b5", fontSize: 10, lineHeight: "18px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 72, flexShrink: 0 }}
                                    >{input.name}</span>
                                    <span style={{ flex: 1, minWidth: 0 }} onMouseDown={(e) => e.stopPropagation()}>
                                        <NodeValueControl
                                            input={input}
                                            saving={savingValueKey === `${node.id}:${input.name}`}
                                            onCommit={(value) => void commitNodeValue(node.id, input, value)}
                                        />
                                    </span>
                                </div>
                            ))}
                            {inputs.length > 6 ? <span style={{ color: "#5b6675", fontSize: 10 }}>…还有 {inputs.length - 6} 个（右侧一览可看）</span> : null}
                        </div>
                    );
                }) : null}
            </div>

            <div style={{ paddingTop: 4 }}>
                <Space wrap size={8}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        <span style={{ color: MINI_COLOR.field }}>■</span> 配了字段 &nbsp; <span style={{ color: MINI_COLOR.output }}>■</span> 输出节点 &nbsp; 共 {nodes.length} 节点 / {linksState.length} 连线
                    </Typography.Text>
                    {selectedLink ? <Button size="small" danger icon={<DeleteOutlined />} onClick={() => void removeLink(selectedLink)}>删除选中连线</Button> : null}
                    {selectedLink ? <Tag color="blue">{linksState.find((l) => l.key === selectedLink)?.inputName}</Tag> : null}
                    {dirtyLayout ? <Tag color="orange">布局有改动，未保存</Tag> : null}
                </Space>
            </div>

            <Modal
                title="新增连线（写回工作流）" open={editingLink} onCancel={() => setEditingLink(false)} onOk={submitLink}
                okText="确认并保存" cancelText="取消"
            >
                <Space direction="vertical" style={{ width: "100%" }} size={8}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        来源节点输出连到目标节点的输入槽。保存会修改工作流执行图（自动备份原文件）。
                    </Typography.Text>
                    <Select showSearch placeholder="来源节点" style={{ width: "100%" }} value={linkForm.from || undefined}
                        onChange={(from) => setLinkForm((f) => ({ ...f, from }))}
                        options={nodes.map((n) => ({ value: n.id, label: `${n.id} · ${truncate(n.title, 24)}` }))} />
                    <Select showSearch placeholder="目标节点" style={{ width: "100%" }} value={linkForm.to || undefined}
                        onChange={(to) => setLinkForm((f) => ({ ...f, to, inputName: "" }))}
                        options={nodes.map((n) => ({ value: n.id, label: `${n.id} · ${truncate(n.title, 24)}` }))} />
                    <Select placeholder="目标输入槽" style={{ width: "100%" }} value={linkForm.inputName || undefined}
                        onChange={(inputName) => setLinkForm((f) => ({ ...f, inputName }))}
                        options={(linkableByNode[linkForm.to] ?? []).map((name) => ({ value: name, label: name }))} />
                </Space>
            </Modal>
        </div>
    );
}

function truncate(text: string, max: number) {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

type Scalar = string | number | boolean;

function scalarKind(value: unknown): GraphNodeValueInput["kind"] | null {
    if (typeof value === "boolean") return "boolean";
    if (typeof value === "number" && Number.isFinite(value)) return "number";
    if (typeof value === "string") return "text";
    return null;
}

const SEED_CONTROL_VALUES = new Set(["fixed", "increment", "decrement", "randomize"]);

/**
 * 本地兜底：node-values 接口回来之前先按 workflow 原图算出可改输入（与后端 listGraphNodeValues 同规则，
 * 只是没有 combo 选项）。定位不到的 UI widget 不出现在这里，更不伪造控件。
 */
function localNodeValues(workflow: unknown): Record<string, GraphNodeValueInput[]> {
    const raw = workflow as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, GraphNodeValueInput[]> = {};
    if (Array.isArray((raw as { nodes?: unknown }).nodes)) {
        for (const node of (raw.nodes as RawNode[])) {
            const id = String(node?.id ?? "");
            if (!id || !Array.isArray(node.inputs)) continue;
            const named = (node.widgets_values_named && typeof node.widgets_values_named === "object" ? node.widgets_values_named : null)
                ?? (node.widgets_values && typeof node.widgets_values === "object" && !Array.isArray(node.widgets_values) ? node.widgets_values as Record<string, unknown> : null);
            const values = Array.isArray(node.widgets_values) ? node.widgets_values : [];
            const list: GraphNodeValueInput[] = [];
            let widgetIndex = 0;
            for (const input of node.inputs as Array<Record<string, unknown>>) {
                if (!input?.widget) continue;
                const widget = input.widget && typeof input.widget === "object" ? input.widget as Record<string, unknown> : null;
                const widgetName = typeof widget?.name === "string" ? widget.name : String(input.name ?? "");
                const value = named && Object.hasOwn(named, widgetName) ? named[widgetName] : values[widgetIndex];
                widgetIndex += 1;
                if ((widgetName === "seed" || widgetName === "noise_seed") && SEED_CONTROL_VALUES.has(String(values[widgetIndex]))) widgetIndex += 1;
                if (input.link !== null && input.link !== undefined) continue;
                if (value === undefined || !input.name) continue;
                const kind = scalarKind(value);
                if (!kind) continue;
                list.push({ name: String(input.name), kind, value: value as Scalar });
            }
            if (list.length) out[id] = list;
        }
        return out;
    }
    for (const [id, node] of Object.entries(raw)) {
        const entry = node as RawNode | null;
        if (!entry || typeof entry !== "object" || Array.isArray(entry.inputs)) continue;
        const inputs = entry.inputs as Record<string, unknown> | undefined;
        if (!inputs) continue;
        const list: GraphNodeValueInput[] = [];
        for (const [name, value] of Object.entries(inputs)) {
            if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "number") continue;
            const kind = scalarKind(value);
            if (!kind) continue;
            list.push({ name, kind, value: value as Scalar });
        }
        if (list.length) out[id] = list;
    }
    return out;
}

/** 单个标量输入的编辑控件：文本回车/失焦提交、数字同理、布尔即时切换、枚举下拉即时提交。 */
function NodeValueControl({ input, saving, onCommit }: { input: GraphNodeValueInput; saving: boolean; onCommit: (value: Scalar) => void }) {
    const [draft, setDraft] = useState<string>(String(input.value));
    useEffect(() => { setDraft(String(input.value)); }, [input.value, input.name]);

    const stop = { onMouseDown: (e: ReactMouseEvent) => e.stopPropagation() };
    if (input.kind === "boolean") {
        return (
            <span {...stop} style={{ display: "inline-flex", alignItems: "center", height: 18 }}>
                <Switch size="small" checked={Boolean(input.value)} loading={saving} onChange={(checked) => onCommit(checked)} />
            </span>
        );
    }
    const choices = readFieldOptions(input.options);
    if (input.kind === "combo" && choices.length) {
        return (
            <span {...stop} style={{ display: "block" }}>
                <Select
                    size="small" style={{ width: "100%" }} value={String(input.value)} loading={saving} disabled={saving}
                    options={choices.map((option) => ({ value: String(option), label: String(option) }))}
                    onChange={(value) => onCommit(String(value))}
                />
            </span>
        );
    }
    if (input.kind === "number") {
        return (
            <span {...stop} style={{ display: "block" }}>
                <InputNumber
                    size="small" style={{ width: "100%" }} value={Number.isFinite(Number(draft)) && draft.trim() !== "" ? Number(draft) : null} disabled={saving}
                    onChange={(value) => setDraft(value === null || value === undefined ? "" : String(value))}
                    onBlur={() => { const next = Number(draft); if (draft.trim() !== "" && Number.isFinite(next)) onCommit(next); else setDraft(String(input.value)); }}
                    onPressEnter={() => { const next = Number(draft); if (draft.trim() !== "" && Number.isFinite(next)) onCommit(next); }}
                />
            </span>
        );
    }
    return (
        <span {...stop} style={{ display: "block" }}>
            <Input
                size="small" style={{ width: "100%" }} value={draft} disabled={saving}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => { if (draft !== String(input.value)) onCommit(draft); }}
                onPressEnter={() => { if (draft !== String(input.value)) onCommit(draft); }}
            />
        </span>
    );
}

/** 列出目标节点可接收连线的 input（API 图看 [id,slot]/null，UI 图看 inputs[].name）。 */
function linkableInputsOf(workflow: Record<string, unknown>, nodeId: string): string[] {
    const target = workflow[nodeId];
    if (target && typeof target === "object" && !Array.isArray(target)) {
        const inputs = (target as Record<string, unknown>).inputs;
        if (inputs && typeof inputs === "object" && !Array.isArray(inputs)) {
            return Object.entries(inputs).filter(([, value]) => value === null || (Array.isArray(value) && typeof value[0] === "string")).map(([name]) => name);
        }
    }
    const graph = workflow as { nodes?: Array<Record<string, unknown>> };
    if (Array.isArray(graph.nodes)) {
        const node = graph.nodes.find((n) => String(n?.id) === nodeId);
        if (node && Array.isArray(node.inputs)) {
            return (node.inputs as Array<Record<string, unknown>>).filter((i) => i && i.name).map((i) => String(i.name));
        }
    }
    return [];
}

function normalize(workflow: unknown, fieldNodes: string[], outputNodes: string[]): { nodes: CanvasNode[]; links: CanvasLink[] } {
    const raw = workflow as { nodes?: RawNode[]; links?: Array<unknown> } | null;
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
                x: pos[0], y: pos[1],
                w: Array.isArray(size) ? size[0] || 260 : 260,
                h: Array.isArray(size) ? size[1] || 60 : 60,
                field: fieldSet.has(id), output: outputSet.has(id),
            };
        });
        const links: CanvasLink[] = (raw.links ?? []).map((link, index) => {
            const row = Array.isArray(link) ? link as Array<number | string> : null;
            const obj = row ? null : link as Record<string, unknown>;
            const from = String(row ? row[1] : obj?.origin_id ?? "");
            const to = String(row ? row[3] : obj?.target_id ?? "");
            const key = `link:${row ? row[0] : index}`;
            return { from, to, inputName: `槽${index}`, key };
        }).filter((link) => link.from && link.to);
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
            x: 40 + depth * 300, y: 40 + row * 90, w: 240, h: 56,
            field: fieldSet.has(id), output: outputSet.has(id),
        };
    });
    const links: CanvasLink[] = [];
    for (const id of ids) {
        for (const [name, value] of Object.entries((apiGraph[id]?.inputs ?? {}) as Record<string, unknown>)) {
            if (Array.isArray(value) && typeof value[0] === "string" && apiGraph[String(value[0])]) {
                links.push({ from: String(value[0]), to: id, inputName: name, key: `${id}:${name}` });
            }
        }
    }
    return { nodes, links };
}
