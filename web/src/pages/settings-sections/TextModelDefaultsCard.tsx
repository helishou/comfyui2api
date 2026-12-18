import { useEffect, useState } from "react";
import { Alert, App as AntApp, Button, Card, Select, Space, Typography } from "antd";
import { Link, useLocation } from "react-router-dom";

import { api } from "../../api";

type LlmState = Awaited<ReturnType<typeof api.llmState>>;
type Draft = Pick<LlmState["settings"], "defaultModel" | "reasoningEffort">;

export function TextModelDefaultsCard() {
    const { message } = AntApp.useApp();
    const { hash } = useLocation();
    const [state, setState] = useState<LlmState | null>(null);
    const [draft, setDraft] = useState<Draft>({ defaultModel: "", reasoningEffort: "" });
    const [error, setError] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        let alive = true;
        api.llmState()
            .then((value) => {
                if (!alive) return;
                setState(value);
                setDraft(value.settings);
            })
            .catch((err: Error) => { if (alive) setError(err.message); });
        return () => { alive = false; };
    }, [attempt]);

    useEffect(() => {
        if (hash === "#text-model-defaults") {
            document.getElementById("text-model-defaults")?.scrollIntoView({ block: "nearest" });
        }
    }, [hash]);

    const dirty = Boolean(state && (draft.defaultModel !== state.settings.defaultModel ||
        draft.reasoningEffort !== state.settings.reasoningEffort));
    const models = state?.models ?? [];
    const options = models.map(({ id, qualifiedId, channel }) => ({
        value: qualifiedId, label: `${id}（${channel}）`,
    }));

    const legacyModel = models.find(({ id }) => id === draft.defaultModel);
    if (draft.defaultModel && !options.some(({ value }) => value === draft.defaultModel)) {
        options.unshift({
            value: draft.defaultModel,
            label: legacyModel ? `${legacyModel.id}（${legacyModel.channel}）` : draft.defaultModel,
        });
    }

    const save = async () => {
        if (!state || !dirty || saving) return;
        setSaving(true);
        try {
            const settings = await api.saveLlmSettings({
                ...(draft.defaultModel !== state.settings.defaultModel ? { defaultModel: draft.defaultModel } : {}),
                ...(draft.reasoningEffort !== state.settings.reasoningEffort ? { reasoningEffort: draft.reasoningEffort } : {}),
            });
            setState((previous) => previous && { ...previous, settings: { ...previous.settings, ...settings } });
            setDraft(settings);
            message.success("文字模型默认值已保存");
        } catch (err) {
            message.error(`保存失败：${(err as Error).message}`);
        } finally {
            setSaving(false);
        }
    };

    return (
        <Card
            id="text-model-defaults"
            title="文字模型默认值"
            size="small"
            loading={!state && error === null}
            extra={<Link to="/text">管理文字模型</Link>}
        >
            {error !== null ? (
                <Alert
                    type="error"
                    showIcon
                    title="读取文字模型设置失败"
                    description={error}
                    action={<Button onClick={() => { setError(null); setAttempt((value) => value + 1); }}>重试</Button>}
                />
            ) : state ? (
                <Space direction="vertical" size="middle" style={{ width: "100%" }}>
                    <Typography.Text type="secondary">
                        未单独指定模型的工作流使用此默认值。开启对外暴露时，default-text 也指向该模型。解析思考等级不会修改渠道默认值。
                    </Typography.Text>
                    <Space wrap size={16} align="end">
                        <Space direction="vertical" size={4}>
                            <label htmlFor="default-text-model">默认文字模型</label>
                            <Select
                                id="default-text-model"
                                showSearch={{ optionFilterProp: "label" }}
                                style={{ width: "min(280px, 65vw)" }}
                                placeholder="请先接入文字模型"
                                value={draft.defaultModel || undefined}
                                disabled={saving || models.length === 0}
                                onChange={(defaultModel) => setDraft((previous) => ({ ...previous, defaultModel }))}
                                options={options}
                            />
                        </Space>
                        <Space direction="vertical" size={4}>
                            <label htmlFor="default-llm-effort">解析思考等级</label>
                            <Select
                                id="default-llm-effort"
                                style={{ width: 168 }}
                                value={draft.reasoningEffort}
                                disabled={saving}
                                onChange={(reasoningEffort) => setDraft((previous) => ({ ...previous, reasoningEffort }))}
                                options={[
                                    { value: "", label: "跟随渠道默认" },
                                    { value: "off", label: "关闭思考（off）" },
                                    { value: "minimal", label: "minimal" },
                                    { value: "low", label: "low" },
                                    { value: "medium", label: "medium" },
                                    { value: "high", label: "high" },
                                ]}
                            />
                        </Space>
                        <Button type="primary" loading={saving} disabled={!dirty} onClick={save}>保存</Button>
                    </Space>
                </Space>
            ) : null}
        </Card>
    );
}
