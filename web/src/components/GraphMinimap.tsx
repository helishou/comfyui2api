import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/** 小地图里的节点色块形状（与世界坐标一致）。 */
type MiniNode = { id: string; x: number; y: number; w: number; h: number; color: string };

export function GraphMinimap({
    nodes,
    view,
    holderSize,
    bounds,
    onNavigate,
}: {
    nodes: MiniNode[];
    /** 与 GraphView 一致的 {scale, tx, ty}：世界点 = (屏幕点 - t) / scale */
    view: { scale: number; tx: number; ty: number };
    holderSize: { width: number; height: number };
    bounds: { width: number; height: number };
    onNavigate: (worldX: number, worldY: number) => void;
}) {
    const ref = useRef<HTMLDivElement | null>(null);
    const [dragging, setDragging] = useState(false);
    const width = 210;
    const height = 130;

    const { scale, offsetX, offsetY } = useMemo(() => {
        // bounds 世界范围之外再留一圈边距，节点贴边时不被裁掉
        const worldW = Math.max(bounds.width, 400);
        const worldH = Math.max(bounds.height, 260);
        const s = Math.min(width / worldW, height / worldH);
        return { scale: s, offsetX: (width - worldW * s) / 2, offsetY: (height - worldH * s) / 2 };
    }, [bounds.width, bounds.height]);

    const viewportRect = useMemo(() => {
        const vx = -view.tx / view.scale;
        const vy = -view.ty / view.scale;
        const vw = holderSize.width / view.scale;
        const vh = holderSize.height / view.scale;
        return {
            left: vx * scale + offsetX,
            top: vy * scale + offsetY,
            width: Math.max(vw * scale, 4),
            height: Math.max(vh * scale, 4),
        };
    }, [view, holderSize, scale, offsetX, offsetY]);

    const navigate = useCallback((clientX: number, clientY: number) => {
        const rect = ref.current?.getBoundingClientRect();
        if (!rect) return;
        const worldX = (clientX - rect.left - offsetX) / scale;
        const worldY = (clientY - rect.top - offsetY) / scale;
        onNavigate(worldX, worldY);
    }, [offsetX, offsetY, scale, onNavigate]);

    useEffect(() => {
        if (!dragging) return;
        const move = (e: PointerEvent) => navigate(e.clientX, e.clientY);
        const up = () => setDragging(false);
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", up);
        return () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
            window.removeEventListener("pointercancel", up);
        };
    }, [dragging, navigate]);

    return (
        <div
            data-canvas-no-zoom
            style={{
                position: "absolute", right: 10, bottom: 10, width, height, zIndex: 20,
                border: "1px solid #3a4657", borderRadius: 6, background: "rgba(13,15,19,0.92)",
                overflow: "hidden", cursor: "crosshair",
            }}
            title="小地图：点击或拖动跳转视口"
        >
            <div
                ref={ref}
                style={{ position: "relative", width: "100%", height: "100%" }}
                onPointerDown={(e) => {
                    e.preventDefault();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    setDragging(true);
                    navigate(e.clientX, e.clientY);
                }}
            >
                {nodes.map((node) => (
                    <div
                        key={node.id}
                        style={{
                            position: "absolute",
                            left: node.x * scale + offsetX,
                            top: node.y * scale + offsetY,
                            width: Math.max(node.w * scale, 2),
                            height: Math.max(node.h * scale, 2),
                            background: node.color,
                            opacity: 0.85,
                            borderRadius: 1,
                        }}
                    />
                ))}
                <div style={{
                    position: "absolute",
                    left: viewportRect.left,
                    top: viewportRect.top,
                    width: viewportRect.width,
                    height: viewportRect.height,
                    border: "1px solid #5aa9ff",
                    background: "rgba(90,169,255,0.12)",
                    pointerEvents: "none",
                }} />
            </div>
        </div>
    );
}
