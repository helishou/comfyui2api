import { useMemo, useState } from "react";
import { Alert, Button, Empty, Input, Pagination, Spin, Tag, Typography } from "antd";
import { ReloadOutlined, SearchOutlined } from "@ant-design/icons";

import { PrefTable } from "../../components/PrefTable";
import { filterLocalWorkflowFiles, localWorkflowKey, type LocalWorkflowFile } from "../../lib/local-workflow-files";

const PAGE_SIZE = 8;
const fileSize = (bytes: number) => `${Math.round(bytes / 1024)} KB`;
const formatTag = (ui: boolean) => <Tag color={ui ? "green" : undefined}>{ui ? "UI" : "API"}</Tag>;

type Props = {
    files: LocalWorkflowFile[];
    loading: boolean;
    error?: string;
    compact: boolean;
    importingKey?: string;
    onRefresh: () => void;
    onImport: (file: LocalWorkflowFile) => void;
};

export function LocalWorkflowPicker({ files, loading, error, compact, importingKey, onRefresh, onImport }: Props) {
    const [query, setQuery] = useState("");
    const [page, setPage] = useState(1);
    const matches = useMemo(() => filterLocalWorkflowFiles(files, query), [files, query]);
    const current = Math.min(page, Math.max(1, Math.ceil(matches.length / PAGE_SIZE)));
    const pageFiles = matches.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
    const searching = Boolean(query.trim());
    const empty = <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={error && !files.length ? "暂无可显示的文件列表" : searching ? "没有匹配的工作流文件" : "未找到本机工作流文件"}>
        {searching ? <Button size="small" onClick={() => { setQuery(""); setPage(1); }}>清除搜索</Button> : null}
    </Empty>;
    const importButton = (file: LocalWorkflowFile) => {
        const key = localWorkflowKey(file);
        return <Button size={compact ? "middle" : "small"} type="link" aria-label={`从 ${file.instance} 导入 ${file.relativePath}`}
            disabled={importingKey !== undefined && importingKey !== key}
            loading={importingKey === key} onClick={() => onImport(file)}>导入</Button>;
    };

    return (
        <div className="local-workflow-picker">
            <div className="local-workflow-picker__toolbar">
                <Input aria-label="搜索本机工作流" placeholder="搜索文件路径或实例" prefix={<SearchOutlined />}
                    allowClear value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} />
                <Button icon={<ReloadOutlined />} loading={loading} onClick={onRefresh}>刷新</Button>
            </div>
            {error ? <Alert type="warning" showIcon message="读取本机工作流列表失败" description={error} /> : null}
            <Typography.Text type="secondary" role="status">
                {loading ? "正在读取文件列表…" : error && !files.length ? "文件数未知" : searching ? `匹配 ${matches.length} / ${files.length} 个文件` : `共 ${files.length} 个文件`}
                {" · 实例目录 user/default/workflows"}
            </Typography.Text>
            {compact ? (
                <Spin spinning={loading}>
                    {pageFiles.length ? <ul className="local-workflow-picker__files">{pageFiles.map(file => (
                        <li key={localWorkflowKey(file)}>
                            <div className="local-workflow-picker__file">
                                <span className="local-workflow-picker__path">{file.relativePath}</span>
                                <Typography.Text type="secondary">{formatTag(file.ui)}{file.instance} · {fileSize(file.bytes)}</Typography.Text>
                            </div>
                            {importButton(file)}
                        </li>
                    ))}</ul> : loading ? <div aria-hidden="true" style={{ minHeight: 64 }} /> : empty}
                </Spin>
            ) : (
                <PrefTable<LocalWorkflowFile> tableKey="librarypage-2" size="small" rowKey={localWorkflowKey}
                    dataSource={pageFiles} loading={loading} pagination={false}
                    locale={{ emptyText: loading ? "正在读取文件列表…" : empty }}
                    columns={[
                        { title: "文件", dataIndex: "relativePath", width: 360, render: (_, file) => (
                            <div className="local-workflow-picker__file">
                                <span>{formatTag(file.ui)}{file.relativePath}</span>
                                <Typography.Text type="secondary">{file.instance}</Typography.Text>
                            </div>
                        ) },
                        { title: "大小", dataIndex: "bytes", width: 90, render: fileSize },
                        { title: "操作", width: 80, fixed: "right", render: (_, file) => importButton(file) },
                    ]} />
            )}
            {matches.length > PAGE_SIZE ? <Pagination size="small" current={current} pageSize={PAGE_SIZE} total={matches.length}
                showLessItems={compact} showSizeChanger={false} onChange={setPage} /> : null}
        </div>
    );
}
