import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { useRunResource } from "../hooks/use-run-resource";
import "./tela-live-preview.css";

type Frame = NonNullable<Awaited<ReturnType<typeof api.telaPreview>>>;

/** Key the viewer by task even if a parent reuses its component across tasks. */
export function TelaRunPreview({ taskId, auto }: { taskId: string; auto: boolean }) {
    return <TelaFrameViewer key={taskId} taskId={taskId} auto={auto} />;
}

function TelaFrameViewer({ taskId, auto }: { taskId: string; auto: boolean }) {
    const fetchFrame = useCallback((signal: AbortSignal) => api.telaPreview(taskId, signal), [taskId]);
    const frame = useRunResource(fetchFrame, { auto, enabled: auto, intervalMs: 1000 });
    const [last, setLast] = useState<Frame | null>(null);
    const [url, setUrl] = useState<string | null>(null);
    // Temporary 404 or an interrupted read must not turn a previously visible
    // frame into a blank panel. A repeated sequence is not a new visual frame.
    useEffect(() => {
        const next = frame.data;
        if (!next) return;
        setLast(old => old && old.seq !== null && old.seq === next.seq ? old : next);
    }, [frame.data]);
    const image = last?.image;
    useEffect(() => {
        if (!image) return;
        const next = URL.createObjectURL(image);
        setUrl(next);
        return () => URL.revokeObjectURL(next);
    }, [image]);
    return <figure className="run-live-preview" aria-label="Tela 实时预览">
        <figcaption>实时预览{last?.step != null && last.total != null ? ` · ${last.step}/${last.total}` : ""}</figcaption>
        {url && image && <img alt="执行中的预览帧" src={url} />}
        {(!auto || frame.error || !frame.data) && <small className="run-asset-note">
            {!auto ? "自动刷新已暂停" : frame.error ? "暂时读不到预览帧，生成状态不受影响" : last ? "等待下一张预览帧" : "等待首张预览帧"}
        </small>}
    </figure>;
}
