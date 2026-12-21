import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { useRunResource } from "../hooks/use-run-resource";

export function TelaRunPreview({ taskId, auto }: { taskId: string; auto: boolean }) {
    const fetchFrame = useCallback((signal: AbortSignal) => api.telaPreview(taskId, signal), [taskId]);
    const frame = useRunResource(fetchFrame, { auto, enabled: auto });
    const [url, setUrl] = useState<string | null>(null);
    const image = frame.data?.image;
    useEffect(() => {
        if (!image) { setUrl(null); return; }
        const next = URL.createObjectURL(image);
        setUrl(next);
        return () => URL.revokeObjectURL(next);
    }, [image]);
    return <figure className="run-live-preview" aria-label="Tela 实时预览">
        <figcaption>实时预览{frame.data?.step != null && frame.data?.total != null
            ? ` · ${frame.data.step}/${frame.data.total}` : ""}</figcaption>
        {auto && url && image && <img alt="执行中的预览帧" src={url} />}
        {(!auto || frame.error || !image) && <small className="run-asset-note">
            {!auto ? "自动刷新已暂停" : frame.error ? "暂时读不到预览帧，生成状态不受影响" : "等待首张预览帧"}
        </small>}
    </figure>;
}
