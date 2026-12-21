import { useCallback, useState } from "react";
import { Alert, Button, Descriptions, Drawer, Empty, Progress, Select, Space, Spin, Tag, Typography } from "antd";
import { api, type RunDetail } from "../api";
import { formatDuration } from "../lib/format-duration";
import { formatLocalTime } from "../lib/local-time";
import { runName, runStatusColor, runStatusLabel } from "../lib/run-history";
import { useRunResource } from "../hooks/use-run-resource";
import { RunLogPanel } from "./RunLogPanel";
import { OutputPreview } from "./RunMediaPreview";
import { PromptBlock } from "../lib/prompt-display";

const pending = (detail: RunDetail) => ["queued", "running", "awaiting_confirmation"].includes(detail.status);

export function RunDetailDrawer({ id, close, auto, revision }: { id: string | null; close: () => void; auto: boolean; revision: number }) {
    const fetchDetail = useCallback((signal: AbortSignal) => api.runDetail(id!, signal), [id]);
    const resource = useRunResource(fetchDetail, { enabled: Boolean(id), auto, shouldPoll: pending, revision });
    return (
        <Drawer open={Boolean(id)} width={680} onClose={close} title="任务详情" destroyOnHidden>
            {resource.error && <Alert type="error" showIcon message="读取任务详情失败" description={resource.error} />}
            {resource.data ? <RunDetailBody key={resource.data.id} detail={resource.data} /> : resource.loading ? <Spin /> : null}
        </Drawer>
    );
}

function RunDetailBody({ detail }: { detail: RunDetail }) {
    const [selectedLog, setSelectedLog] = useState<string>();
    const [showEvents, setShowEvents] = useState(false);
    const log = detail.logs.find((item) => item.id === selectedLog) ?? detail.logs[0];
    const values = [
        ["任务 ID", detail.taskId ?? detail.runtimeTaskId], ["日志 ID", log?.id], ["工作流", detail.workflow], ["模型", detail.model], ["平台", detail.platform],
        ["创建时间", formatLocalTime(detail.createdAt)], ["耗时", formatDuration(detail.durationMs)],
    ].filter((pair) => pair[1]);
    return <Space direction="vertical" size={18} style={{ width: "100%" }}>
        <Space wrap>
            <Typography.Text strong>{runName(detail)}</Typography.Text>
            <Tag color={runStatusColor(detail.status)}>{runStatusLabel(detail.status)}</Tag>
        </Space>
        <Descriptions size="small" column={1} items={values.map(([label, value]) => ({
            key: label!, label, children: <Typography.Text copyable={label?.endsWith(" ID")}>{value}</Typography.Text>,
        }))} />
        {detail.progress != null && (detail.status === "running" || detail.status === "queued") &&
            <Progress percent={Math.round(detail.progress * 100)} />}
        {detail.task?.preview?.dataUrl && <div>
            <Typography.Text strong>实时预览{detail.task.preview.step != null && detail.task.preview.total != null ? `（${detail.task.preview.step}/${detail.task.preview.total}）` : ""}</Typography.Text>
            <div><img alt="执行中的预览帧" src={detail.task.preview.dataUrl} style={{ maxWidth: "100%", maxHeight: 300 }} /></div>
        </div>}
        {detail.task?.longVideoRecovery && <details>
            <summary>长视频接续信息</summary>
            <pre className="engine-json">{JSON.stringify(detail.task.longVideoRecovery, null, 2)}</pre>
        </details>}
        {detail.error && log?.error !== detail.error && <Alert type="error" message="任务错误" description={<Typography.Text copyable style={{ whiteSpace: "pre-wrap" }}>{detail.error}</Typography.Text>} />}
        {!log && detail.prompt && <PromptBlock text={detail.prompt} label="提示词" />}
        {detail.outputs.length > 0 && <div>
            <Typography.Text strong>全部产物（{detail.outputs.length}）</Typography.Text>
            <div className="drawer-outputs">{detail.outputs.map((output, index) => <OutputPreview key={output.url} output={output} index={index} className="drawer-output" />)}</div>
        </div>}
        {detail.task && <div>
            <Button size="small" onClick={() => setShowEvents((old) => !old)}>{showEvents ? "收起" : "查看"}执行事件（{detail.task.events?.length ?? 0}）</Button>
            {showEvents && <pre className="engine-json" style={{ maxHeight: 300, overflow: "auto", whiteSpace: "pre-wrap" }}>{JSON.stringify(detail.task.events ?? [], null, 2)}</pre>}
        </div>}
        <div>
            <Typography.Title level={5}>生成日志{detail.logs.length > 1 ? `（${detail.logs.length}）` : ""}</Typography.Title>
            {detail.logs.length > 1 && <Select aria-label="选择生成日志" style={{ width: "100%", marginBottom: 12 }} value={log?.id} onChange={setSelectedLog}
                options={detail.logs.map((item) => ({ value: item.id, label: `${formatLocalTime(item.createdAt)} · ${runStatusLabel(item.status)} · ${item.id}` }))} />}
            {log ? <RunLogPanel key={log.id} opened={log} linkedOutputs={detail.logs.length > 1 ? detail.outputs : undefined} /> :
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无生成日志" />}
        </div>
    </Space>;
}
