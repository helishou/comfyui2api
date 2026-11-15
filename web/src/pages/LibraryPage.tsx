import { useEffect, useMemo, useState } from "react";
import { App as AntApp, Button, Input, Popconfirm, Space, Table, Tag, Tooltip, Typography, Upload } from "antd";
import { CloudUploadOutlined, DownloadOutlined, EyeOutlined, ReloadOutlined, UploadOutlined } from "@ant-design/icons";
import { Link } from "react-router-dom";

import { api, type WorkflowSummary } from "../api";

export function LibraryPage() {
    const { message } = AntApp.useApp();
    const [rows, setRows] = useState<WorkflowSummary[]>([]);
    const [loading, setLoading] = useState(false);
    const [keyword, setKeyword] = useState("");
    const [uploadName, setUploadName] = useState("");

    const load = () => {
        setLoading(true);
        api.workflows()
            .then((value) => setRows(value.data))
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    };
    useEffect(load, []);

    const filtered = useMemo(() => {
        const text = keyword.trim().toLowerCase();
        if (!text) return rows;
        return rows.filter((row) => row.name.toLowerCase().includes(text) || (row.title ?? "").toLowerCase().includes(text));
    }, [rows, keyword]);

    return (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Space wrap>
                <Typography.Title level={5} style={{ margin: 0 }}>
                    工作流库（{rows.length}）
                </Typography.Title>
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    刷新
                </Button>
                <Input.Search allowClear placeholder="按名称/标题过滤" style={{ width: 260 }} value={keyword} onChange={(event) => setKeyword(event.target.value)} />
            </Space>

            <Space wrap>
                <Input style={{ width: 260 }} placeholder="上传后的文件名，如 my-workflow.json" value={uploadName} onChange={(event) => setUploadName(event.target.value)} />
                <Upload
                    accept=".json"
                    showUploadList={false}
                    beforeUpload={(file) => {
                        file.text()
                            .then((text) => {
                                const workflow = JSON.parse(text) as unknown;
                                return api.upload(uploadName.trim() || file.name, workflow);
                            })
                            .then((result) => {
                                message.success(`已上传 ${result.name}`);
                                load();
                            })
                            .catch((error: Error) => message.error(`上传失败：${error.message}`));
                        return false;
                    }}
                >
                    <Button icon={<UploadOutlined />}>上传工作流 JSON</Button>
                </Upload>
                <Typography.Text type="secondary">内置工作流随包发布，删不掉；自定义的上传到 custom/ 下。</Typography.Text>
            </Space>

            <Table<WorkflowSummary>
                size="small"
                rowKey="name"
                loading={loading}
                dataSource={filtered}
                pagination={{ pageSize: 20, hideOnSinglePage: true }}
                columns={[
                    {
                        title: "标题",
                        dataIndex: "title",
                        render: (title: string | undefined, row) => (
                            <Space size={6}>
                                <Link to={`/w/${encodeURIComponent(row.name)}`}>{title || row.name}</Link>
                                {row.builtin ? <Tag color="blue">内置</Tag> : null}
                            </Space>
                        ),
                    },
                    {
                        title: "文件名",
                        dataIndex: "name",
                        render: (name: string) => <Typography.Text type="secondary" copyable={{ text: name }}>{name}</Typography.Text>,
                    },
                    {
                        title: "字段",
                        dataIndex: "fieldCount",
                        width: 90,
                        render: (count: number | undefined) => (count === undefined ? "—" : `${count} 个`),
                    },
                    {
                        title: "运行位置",
                        width: 110,
                        render: (_, row) => row.config?.runTarget ?? "local",
                    },
                    {
                        title: "输出节点",
                        width: 130,
                        render: (_, row) => (row.config?.outputNodes?.length ? row.config.outputNodes.join(", ") : <Typography.Text type="secondary">全部</Typography.Text>),
                    },
                    {
                        title: "操作",
                        width: 220,
                        render: (_, row) => (
                            <Space size={4}>
                                <Button size="small" type="link" icon={<EyeOutlined />} href={`/w/${encodeURIComponent(row.name)}`}>
                                    打开
                                </Button>
                                <Tooltip title="下载可再导入的包（含字段配置）">
                                    <Button
                                        size="small"
                                        type="link"
                                        icon={<DownloadOutlined />}
                                        onClick={() =>
                                            api
                                                .exportPackage(row.name)
                                                .then((pkg) => {
                                                    const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: "application/json" });
                                                    const link = document.createElement("a");
                                                    link.href = URL.createObjectURL(blob);
                                                    link.download = `${row.name.replace(/\.json$/, "")}.package.json`;
                                                    link.click();
                                                    URL.revokeObjectURL(link.href);
                                                })
                                                .catch((error: Error) => message.error(error.message))
                                        }
                                    >
                                        导出
                                    </Button>
                                </Tooltip>
                                <Popconfirm
                                    title={`删除 ${row.name}？`}
                                    disabled={row.builtin}
                                    onConfirm={() =>
                                        api
                                            .remove(row.name)
                                            .then(() => {
                                                message.success("已删除");
                                                load();
                                            })
                                            .catch((error: Error) => message.error(error.message))
                                    }
                                >
                                    <Button size="small" type="link" danger disabled={row.builtin} icon={<CloudUploadOutlined />}>
                                        删除
                                    </Button>
                                </Popconfirm>
                            </Space>
                        ),
                    },
                ]}
            />
        </Space>
    );
}
