import { Empty, Space, Tag, Typography } from "antd";

import type { FlatNode } from "../api";

/** 图里点中的节点 → 该节点的输入清单（画布那套「点节点改字段」的等价物）。 */
export function NodeFieldsPanel({
    node,
    mappedInputs,
    onToggleField,
    onTogglePrompt,
}: {
    node: FlatNode;
    /** 已经配成字段的输入名 → 字段 id */
    mappedInputs: Record<string, string>;
    onToggleField: (input: FlatNode["inputs"][number], mapped: boolean) => void;
    onTogglePrompt: (inputName: string) => void;
}) {
    const editable = node.inputs.filter((input) => input.type !== "link");
    return (
        <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Space size={6} wrap>
                <Tag>{node.id}</Tag>
                <Typography.Text strong>{node.classType}</Typography.Text>
                {node.title ? <Typography.Text type="secondary">{node.title}</Typography.Text> : null}
                {node.outputLike ? <Tag color="green">输出</Tag> : null}
            </Space>
            {editable.length === 0 ? (
                <Empty description="这个节点的输入都来自连线，没有可覆写的常量" image={Empty.PRESENTED_IMAGE_SIMPLE} />
            ) : (
                <Space direction="vertical" size={6} style={{ width: "100%" }}>
                    {editable.map((input) => {
                        const mapped = mappedInputs[input.name];
                        return (
                            <Space key={input.name} size={6} style={{ width: "100%", justifyContent: "space-between" }}>
                                <Space size={6}>
                                    <Typography.Text code>{input.name}</Typography.Text>
                                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                        {input.type}
                                        {input.value !== undefined ? ` = ${String(input.value).slice(0, 28)}` : ""}
                                    </Typography.Text>
                                    {mapped ? <Tag color="blue">字段 {mapped}</Tag> : null}
                                </Space>
                                <Space size={4}>
                                    <button
                                        type="button"
                                        onClick={() => onToggleField(input, Boolean(mapped))}
                                        style={{ cursor: "pointer", background: "transparent", border: "1px solid #3a4657", borderRadius: 4, color: "#e6e9ef", padding: "1px 8px", fontSize: 12 }}
                                    >
                                        {mapped ? "取消字段" : "设为字段"}
                                    </button>
                                    {mapped ? (
                                        <button
                                            type="button"
                                            onClick={() => onTogglePrompt(input.name)}
                                            style={{ cursor: "pointer", background: "transparent", border: "1px solid #3a4657", borderRadius: 4, color: "#e6e9ef", padding: "1px 8px", fontSize: 12 }}
                                        >
                                            设为提示词
                                        </button>
                                    ) : null}
                                </Space>
                            </Space>
                        );
                    })}
                </Space>
            )}
        </Space>
    );
}
