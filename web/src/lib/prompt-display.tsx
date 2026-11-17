import { Typography } from "antd";

/** 压缩 JSON 提示词（MOSS Layout 等）格式化后再展示；普通文本原样返回。 */
export function prettyPrompt(text: string): string {
    try {
        const value = JSON.parse(text);
        if (value && typeof value === "object") return JSON.stringify(value, null, 2);
    } catch {
        // 普通文本
    }
    return text;
}

/** 可复制的提示词块：显示格式化结果，复制按钮复制原文。 */
export function PromptBlock({ text, label, maxHeight = 260 }: { text: string; label?: string; maxHeight?: number }) {
    return (
        <div>
            {label ? <Typography.Text type="secondary">{label}</Typography.Text> : null}
            <Typography.Paragraph copyable={{ text }} style={{ marginBottom: 0 }}>
                <pre
                    className="engine-json"
                    style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight, overflow: "auto", fontSize: 12 }}
                >
                    {prettyPrompt(text)}
                </pre>
            </Typography.Paragraph>
        </div>
    );
}

/** 可复制的 JSON 块：对象先格式化，字符串先尝试解析。 */
export function JsonBlock({ value, label, maxHeight = 220 }: { value: unknown; label?: string; maxHeight?: number }) {
    const text = typeof value === "string" ? value : JSON.stringify(value ?? {}, null, 2);
    return (
        <div>
            {label ? <Typography.Text type="secondary">{label}</Typography.Text> : null}
            <Typography.Paragraph copyable={{ text }} style={{ marginBottom: 0 }}>
                <pre
                    className="engine-json"
                    style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight, overflow: "auto", fontSize: 12 }}
                >
                    {prettyPrompt(text)}
                </pre>
            </Typography.Paragraph>
        </div>
    );
}
