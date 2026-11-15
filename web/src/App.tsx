import { useEffect, useState } from "react";
import { Layout, Menu, Input, Button, Space, Tag, Typography, Alert, App as AntApp } from "antd";
import { Link, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { DatabaseOutlined, ThunderboltOutlined, ReloadOutlined, CloudServerOutlined, HistoryOutlined, ClusterOutlined } from "@ant-design/icons";

import { api, getToken, setToken } from "./api";
import { LibraryPage } from "./pages/LibraryPage";
import { WorkflowPage } from "./pages/WorkflowPage";
import { TasksPage } from "./pages/TasksPage";
import { RunningHubPage } from "./pages/RunningHubPage";
import { InstancesPage } from "./pages/InstancesPage";
import { LogsPage } from "./pages/LogsPage";
import { ModelsPage } from "./pages/ModelsPage";

export function App() {
    const { message } = AntApp.useApp();
    const location = useLocation();
    const navigate = useNavigate();
    const [tokenDraft, setTokenDraft] = useState(getToken());
    const [health, setHealth] = useState<{ comfyui: string; data_dir: string; stale?: boolean } | null>(null);
    const [healthError, setHealthError] = useState("");
    const [nonce, setNonce] = useState(0);

    const probe = () => {
        api.health()
            .then((value) => {
                setHealth({ comfyui: value.comfyui, data_dir: value.data_dir, stale: value.stale === true });
                setHealthError("");
            })
            .catch((error: Error) => {
                setHealth(null);
                setHealthError(error.message);
            });
    };

    useEffect(probe, [nonce, tokenDraft]);

    const selected = [location.pathname.startsWith("/tasks") ? "tasks" : location.pathname.startsWith("/runninghub") ? "runninghub" : location.pathname.startsWith("/instances") ? "instances" : location.pathname.startsWith("/logs") ? "logs" : location.pathname.startsWith("/models") ? "models" : "library"];

    return (
        <Layout style={{ minHeight: "100vh" }}>
            <Layout.Header className="engine-header" style={{ background: "#181b22", borderBottom: "1px solid #2a2f3a" }}>
                <Typography.Text strong style={{ fontSize: 15, whiteSpace: "nowrap" }}>
                    media-engine 控制台
                </Typography.Text>
                <Typography.Text type={health ? "success" : "danger"} style={{ whiteSpace: "nowrap" }}>
                    {health ? `ComfyUI ${health.comfyui}` : healthError ? `连接失败：${healthError}` : "连接中…"}
                </Typography.Text>
                <span className="grow" />
                <Space>
                    {health?.data_dir ? <Tag>{health.data_dir}</Tag> : null}
                    <Input.Password
                        style={{ width: 220 }}
                        placeholder="MEDIA_ENGINE_TOKEN（可留空）"
                        value={tokenDraft}
                        onChange={(event) => setTokenDraft(event.target.value)}
                        onBlur={() => {
                            setToken(tokenDraft);
                            setNonce((value) => value + 1);
                        }}
                        onPressEnter={() => {
                            setToken(tokenDraft);
                            setNonce((value) => value + 1);
                        }}
                    />
                    <Button
                        icon={<ReloadOutlined />}
                        onClick={() => {
                            setToken(tokenDraft);
                            setNonce((value) => value + 1);
                            message.success("已刷新");
                        }}
                    >
                        刷新
                    </Button>
                </Space>
            </Layout.Header>
            <Layout>
                <Layout.Sider width={188} theme="dark" style={{ borderRight: "1px solid #2a2f3a" }}>
                    <Menu
                        mode="inline"
                        selectedKeys={selected}
                        style={{ background: "transparent", borderInlineEnd: "none" }}
                        items={[
                            { key: "library", icon: <DatabaseOutlined />, label: <Link to="/">工作流库</Link> },
                            { key: "models", icon: <ClusterOutlined />, label: <Link to="/models">模型</Link> },
                            { key: "tasks", icon: <ThunderboltOutlined />, label: <Link to="/tasks">任务</Link> },
                            { key: "runninghub", icon: <CloudServerOutlined />, label: <Link to="/runninghub">RunningHub</Link> },
                            { key: "instances", icon: <CloudServerOutlined />, label: <Link to="/instances">实例</Link> },
                            { key: "logs", icon: <HistoryOutlined />, label: <Link to="/logs">生成日志</Link> },
                        ]}
                        onClick={({ key }) => navigate(`/${key === "library" ? "" : key}`)}
                    />
                </Layout.Sider>
                <Layout.Content style={{ padding: 16 }}>
                    {health?.stale ? (
                        <Alert
                            type="error"
                            showIcon
                            style={{ marginBottom: 12 }}
                            message="服务端在跑旧构建，页面可能出现空白或报错"
                            description="磁盘上的 dist 比这个进程新（前端已更新、服务端还是旧的）。重启引擎进程即可：停止 8300 端口上的 node，再执行 start-engine.bat。"
                        />
                    ) : null}
                    <Routes>
                        <Route path="/" element={<LibraryPage key={nonce} />} />
                        <Route path="/w/:name" element={<WorkflowPage key={nonce} />} />
                        <Route path="/models" element={<ModelsPage key={nonce} />} />
                        <Route path="/tasks" element={<TasksPage key={nonce} />} />
                        <Route path="/runninghub" element={<RunningHubPage key={nonce} />} />
                        <Route path="/instances" element={<InstancesPage key={nonce} />} />
                        <Route path="/logs" element={<LogsPage key={nonce} />} />
                    </Routes>
                </Layout.Content>
            </Layout>
        </Layout>
    );
}
