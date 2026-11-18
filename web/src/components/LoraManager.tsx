import { useCallback, useEffect, useState } from "react";
import { App as AntApp, Button, InputNumber, Select, Space, Tag, Typography } from "antd";
import { DeleteOutlined, PlusOutlined, SaveOutlined } from "@ant-design/icons";

import { api } from "../api";

type LoraSlot = { name: string; strength: number };
type CurrentSlot = LoraSlot & { id: string };

/**
 * 工作流的 LoRA 链管理：选文件 + 权重，自动接到模型链上。
 * 放在节点图 tab 顶部；改动后保存会重建 LoRA 节点链并刷新工作流。
 */
export function LoraManager({
    workflowName,
    onSaved,
}: {
    workflowName: string;
    onSaved?: () => void;
}) {
    const { message: msg } = AntApp.useApp();
    const [available, setAvailable] = useState<string[]>([]);
    const [slots, setSlots] = useState<LoraSlot[]>([]);
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [dirty, setDirty] = useState(false);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const res = await api.loras(workflowName);
            setAvailable(res.available ?? []);
            setSlots((res.current ?? []).map((slot: CurrentSlot) => ({ name: slot.name, strength: slot.strength })));
            setDirty(false);
        } catch (error) {
            msg.error(error instanceof Error ? error.message : String(error));
        } finally {
            setLoading(false);
        }
    }, [workflowName, msg]);

    useEffect(() => {
        void load();
    }, [load]);

    const update = (index: number, patch: Partial<LoraSlot>) => {
        setSlots((cur) => cur.map((slot, i) => (i === index ? { ...slot, ...patch } : slot)));
        setDirty(true);
    };
    const add = () => {
        setSlots((cur) => [...cur, { name: available[0] ?? "", strength: 1 }]);
        setDirty(true);
    };
    const remove = (index: number) => {
        setSlots((cur) => cur.filter((_, i) => i !== index));
        setDirty(true);
    };
    const save = async () => {
        if (slots.some((slot) => !slot.name)) {
            msg.warning("有 LoRA 还没选文件");
            return;
        }
        setSaving(true);
        try {
            await api.setLoras(workflowName, slots);
            msg.success(`已保存 ${slots.length} 个 LoRA`);
            setDirty(false);
            onSaved?.();
        } catch (error) {
            msg.error(error instanceof Error ? error.message : String(error));
        } finally {
            setSaving(false);
        }
    };

    const options = available.map((name) => ({ value: name, label: name.split(/[\\/]/).pop() || name }));

    return (
        <div style={{ border: "1px solid var(--ant-color-border, #303030)", borderRadius: 8, padding: 10, marginBottom: 10 }}>
            <Space wrap style={{ width: "100%", justifyContent: "space-between" }}>
                <Space size={8} wrap>
                    <Typography.Text strong>LoRA 链</Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        选文件 + 权重，自动接到模型链（按顺序生效）
                    </Typography.Text>
                    {slots.length ? <Tag color="blue">{slots.length} 个</Tag> : null}
                    {dirty ? <Tag color="orange">未保存</Tag> : null}
                </Space>
                <Space size={6}>
                    <Button size="small" icon={<PlusOutlined />} onClick={add} disabled={loading}>
                        添加 LoRA
                    </Button>
                    <Button size="small" icon={<SaveOutlined />} type="primary" onClick={save} loading={saving} disabled={!dirty || loading}>
                        保存
                    </Button>
                    <Button size="small" onClick={load} disabled={loading}>
                        刷新
                    </Button>
                </Space>
            </Space>
            {slots.length ? (
                <Space direction="vertical" size={6} style={{ width: "100%", marginTop: 8 }}>
                    {slots.map((slot, index) => (
                        <Space key={index} size={6} wrap align="center">
                            <Tag>{index + 1}</Tag>
                            <Select
                                size="small"
                                showSearch
                                allowClear
                                style={{ width: 340 }}
                                placeholder="选择 LoRA 文件"
                                value={slot.name || undefined}
                                onChange={(name) => update(index, { name: name ?? "" })}
                                options={options}
                                filterOption={(input, option) => String(option?.label ?? "").toLowerCase().includes(input.toLowerCase())}
                                notFoundContent={available.length ? "无匹配" : "ComfyUI 未返回 LoRA 列表"}
                            />
                            <InputNumber
                                size="small"
                                min={-1}
                                max={2}
                                step={0.05}
                                precision={2}
                                style={{ width: 90 }}
                                value={slot.strength}
                                onChange={(value) => update(index, { strength: Number(value ?? 1) })}
                                addonBefore="权重"
                            />
                            <Button size="small" type="text" danger icon={<DeleteOutlined />} onClick={() => remove(index)} title="移除" />
                        </Space>
                    ))}
                </Space>
            ) : (
                <Typography.Text type="secondary" style={{ fontSize: 12, display: "block", marginTop: 8 }}>
                    还没有 LoRA。点「添加 LoRA」选文件，或用节点图手工加 LoraLoaderModelOnly。
                </Typography.Text>
            )}
        </div>
    );
}
