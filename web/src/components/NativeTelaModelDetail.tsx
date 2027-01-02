import { useEffect, useState } from "react";
import { Alert, Button, Descriptions, Modal, Spin } from "antd";
import { Link } from "react-router-dom";
import { api, type ExposedModelDetail } from "../api";
import { TELA_NATIVE_MODEL } from "../lib/execution-route-location";

/** Built-in Tela entry is not a mutable model registry row or a preset.
 * Show its own read-only specification, even when the gateway is offline. */
export function NativeTelaModelDetail({ open, model = TELA_NATIVE_MODEL, onClose }: { open: boolean; model?: string; onClose: () => void }) {
    const [detail, setDetail] = useState<ExposedModelDetail>();
    const [error, setError] = useState<string>();
    const [revision, setRevision] = useState(0);
    useEffect(() => {
        if (!open) return;
        let active = true;
        setDetail(undefined);
        setError(undefined);
        api.exposedModelDetail(model).then(value => {
            if (active) setDetail(value);
        }).catch((cause: Error) => { if (active) setError(cause.message); });
        return () => { active = false; };
    }, [open, model, revision]);
    return <Modal open={open} onCancel={onClose} title="Tela 原生模型详情"
        footer={<Button onClick={onClose}>关闭</Button>}>
        <Descriptions column={1} items={[
            { key: "id", label: "模型 ID", children: model },
            { key: "title", label: "模型", children: detail?.title ?? (model === TELA_NATIVE_MODEL ? "Tela · MiniMax H3" : "Tela · MAGI-2") },
            { key: "engine", label: "引擎", children: "Tela" },
            { key: "mode", label: "类型", children: "原生入口（非工作流预设）" },
            ...(detail?.standard_params?.roles ? [{ key: "fields", label: "标准参数", children: detail.standard_params.roles.map(role => role.label).join("、") }] : []),
        ]} />
        {error ? <Alert showIcon type="warning" message="无法读取当前模型规格" description={error}
            action={<Button size="small" onClick={() => setRevision(n => n + 1)}>重试</Button>} />
            : !detail && <Spin aria-label="读取 Tela 模型规格" />}
        <Link to="/instances">查看 Tela 引擎配置</Link>
    </Modal>;
}
