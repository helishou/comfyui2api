import { useEffect, useState } from "react";
import { Alert, App as AntApp, Button, Input, Layout, Menu, Popover, Space, Switch, Typography } from "antd";
import { Link, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import {
    ApiOutlined,
    AppstoreOutlined,
    BarChartOutlined,
    BugOutlined,
    CloudServerOutlined,
    DashboardOutlined,
    ClusterOutlined,
    ControlOutlined,
    DatabaseOutlined,
    ExperimentOutlined,
    HistoryOutlined,
    MenuFoldOutlined,
    MenuUnfoldOutlined,
    MessageOutlined,
    ReloadOutlined,
    SearchOutlined,
    SettingOutlined,
    SyncOutlined,
    ThunderboltOutlined,
} from "@ant-design/icons";

import { api, getToken, setToken } from "./api";
import { CommandPalette } from "./components/CommandPalette";
import { resetAllTableWidths } from "./hooks/use-table-preferences";
import { DashboardPage } from "./pages/DashboardPage";
import { LibraryPage } from "./pages/LibraryPage";
import { WorkflowPage } from "./pages/WorkflowPage";
import { TasksPage } from "./pages/TasksPage";
import { RunningHubPage } from "./pages/RunningHubPage";
import { DebugPage } from "./pages/DebugPage";
import { PlaygroundPage } from "./pages/PlaygroundPage";
import { TextModelsPage } from "./pages/TextModelsPage";
import { InstancesPage } from "./pages/InstancesPage";
import { LogsPage } from "./pages/LogsPage";
import { StatsPage } from "./pages/StatsPage";
import { ModelsPage } from "./pages/ModelsPage";
import { OmniPage } from "./pages/OmniPage";
import { SyncPage } from "./pages/SyncPage";
import { SettingsPage } from "./pages/SettingsPage";

const NAV = [
    { key: "overview", path: "/", icon: <DashboardOutlined />, label: "总览", group: "概览" },
    { key: "library", path: "/library", icon: <DatabaseOutlined />, label: "工作流库", group: "工作台" },
    { key: "try", path: "/try", icon: <ExperimentOutlined />, label: "试用", group: "工作台" },
    { key: "tasks", path: "/tasks", icon: <ThunderboltOutlined />, label: "任务", group: "工作台" },
    { key: "logs", path: "/logs", icon: <HistoryOutlined />, label: "生成日志", group: "工作台" },
    { key: "stats", path: "/stats", icon: <BarChartOutlined />, label: "统计", group: "工作台" },
    { key: "models", path: "/models", icon: <ClusterOutlined />, label: "模型", group: "模型与资源" },
    { key: "omni", path: "/omni", icon: <AppstoreOutlined />, label: "全能模型", group: "模型与资源" },
    { key: "text", path: "/text", icon: <MessageOutlined />, label: "文字模型", group: "模型与资源" },
    { key: "runninghub", path: "/runninghub", icon: <CloudServerOutlined />, label: "RunningHub", group: "模型与资源" },
    { key: "instances", path: "/instances", icon: <ApiOutlined />, label: "实例", group: "系统" },
    { key: "sync", path: "/sync", icon: <SyncOutlined />, label: "同步对比", group: "系统" },
    { key: "debug", path: "/debug", icon: <BugOutlined />, label: "调试", group: "系统" },
    { key: "settings", path: "/settings", icon: <ControlOutlined />, label: "杂项设置", group: "系统" },
];

const NAV_GROUPS = [...new Set(NAV.map((item) => item.group))];

export function App() {
    const { message } = AntApp.useApp();
    const location = useLocation();
    const navigate = useNavigate();
    const [tokenDraft, setTokenDraft] = useState(getToken());
    const [health, setHealth] = useState<{ comfyui: string; data_dir: string; stale?: boolean } | null>(null);
    const [healthError, setHealthError] = useState("");
    const [nonce, setNonce] = useState(0);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [paletteOpen, setPaletteOpen] = useState(false);
    const [compact, setCompact] = useState(() => localStorage.getItem("comfyui2api.ui.density") === "compact");
    const [collapsed, setCollapsed] = useState(() => localStorage.getItem("comfyui2api.ui.sidebarCollapsed") === "1");

    useEffect(() => {
        document.documentElement.dataset.density = compact ? "compact" : "comfortable";
        localStorage.setItem("comfyui2api.ui.density", compact ? "compact" : "comfortable");
    }, [compact]);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
                event.preventDefault();
                setPaletteOpen(true);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);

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

    useEffect(() => {
        localStorage.setItem("comfyui2api.ui.sidebarCollapsed", collapsed ? "1" : "0");
    }, [collapsed]);

    const active = location.pathname.startsWith("/w/")
        ? "library"
        : NAV.find((item) => (item.path === "/" ? location.pathname === "/" : location.pathname.startsWith(item.path)))?.key ?? "overview";
    const applyToken = () => {
        setToken(tokenDraft);
        setNonce((value) => value + 1);
    };

    return (
        <Layout className="engine-shell">
            <Layout.Header className="engine-header">
                <Button
                    type="text"
                    icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
                    title={collapsed ? "展开侧边栏" : "收起侧边栏"}
                    onClick={() => setCollapsed((value) => !value)}
                />
                <div className="brand">
                    <span className="brand-dot" />
                    comfyui2api
                </div>
                <span className={`status-pill ${health ? "" : "off"}`} title={healthError || undefined}>
                    <span className="dot" />
                    {health ? `ComfyUI ${health.comfyui.replace(/^https?:\/\//, "")}` : healthError ? `连接失败` : "连接中…"}
                </span>
                <span className="grow" />
                <Space size={6}>
                    <Button type="text" icon={<SearchOutlined />} title="全局搜索（Ctrl/⌘+K）" onClick={() => setPaletteOpen(true)} />
                    <Popover
                        trigger="click"
                        open={settingsOpen}
                        onOpenChange={setSettingsOpen}
                        placement="bottomRight"
                        title="接 口 设 置"
                        content={
                            <div style={{ width: 340, display: "flex", flexDirection: "column", gap: 10 }}>
                                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                    令牌只存在这台机器的浏览器里；数据目录由服务端决定。
                                </Typography.Text>
                                <Input.Password
                                    placeholder="MEDIA_ENGINE_TOKEN（可留空）"
                                    value={tokenDraft}
                                    onChange={(event) => setTokenDraft(event.target.value)}
                                    onPressEnter={() => {
                                        applyToken();
                                        setSettingsOpen(false);
                                    }}
                                />
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                                    <Typography.Text style={{ fontSize: 12 }}>紧凑密度</Typography.Text>
                                    <Switch size="small" checked={compact} onChange={setCompact} />
                                </div>
                                <Button size="small" onClick={resetAllTableWidths}>恢复所有表格列宽</Button>
                                <Space size={8} wrap>
                                    <Button size="small" type="primary" onClick={() => { applyToken(); setSettingsOpen(false); }}>
                                        保存并重连
                                    </Button>
                                    {health?.data_dir ? (
                                        <Typography.Text type="secondary" style={{ fontSize: 11 }} copyable={{ text: health.data_dir }}>
                                            {health.data_dir}
                                        </Typography.Text>
                                    ) : null}
                                </Space>
                            </div>
                        }
                    >
                        <Button type="text" icon={<SettingOutlined />} />
                    </Popover>
                    <Button
                        type="text"
                        icon={<ReloadOutlined />}
                        title="刷新"
                        onClick={() => {
                            applyToken();
                            message.success("已刷新");
                        }}
                    />
                </Space>
            </Layout.Header>
            <Layout>
                <Layout.Sider className="engine-sider" width={196} collapsedWidth={56} collapsed={collapsed} theme="dark">
                    <Menu
                        mode="inline"
                        selectedKeys={[active]}
                        items={NAV_GROUPS.map((group) => ({
                            type: "group" as const,
                            label: group,
                            children: NAV.filter((item) => item.group === group).map((item) => ({
                                key: item.key,
                                icon: item.icon,
                                label: <Link to={item.path}>{item.label}</Link>,
                            })),
                        }))}
                        onClick={({ key }) => navigate(NAV.find((item) => item.key === key)?.path ?? "/")}
                    />
                </Layout.Sider>
                <Layout.Content className="engine-content">
                    {health?.stale ? (
                        <Alert
                            type="error"
                            showIcon
                            style={{ marginBottom: 14 }}
                            message="服务端在跑旧构建，页面可能空白或报错"
                            description={
                                <Space direction="vertical" size={4}>
                                    <span>磁盘上的 dist 比这个进程新。在仓库根目录执行：</span>
                                    <Typography.Text code copyable={{ text: "powershell -File scripts/dev-local-stop.ps1 && npm run dev:local" }}>
                                        powershell -File scripts/dev-local-stop.ps1 &amp;&amp; npm run dev:local
                                    </Typography.Text>
                                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>只影响 8300/17370/17371/3001，不会动影策的 3000/8081。</Typography.Text>
                                </Space>
                            }
                        />
                    ) : null}
                    <Routes>
                        <Route path="/" element={<DashboardPage key={nonce} />} />
                        <Route path="/library" element={<LibraryPage key={nonce} />} />
                        <Route path="/w/:name" element={<WorkflowPage key={nonce} />} />
                        <Route path="/try" element={<PlaygroundPage key={nonce} />} />
                        <Route path="/models" element={<ModelsPage key={nonce} />} />
                        <Route path="/omni" element={<OmniPage key={nonce} />} />
                        <Route path="/tasks" element={<TasksPage key={nonce} />} />
                        <Route path="/runninghub" element={<RunningHubPage key={nonce} />} />
                        <Route path="/instances" element={<InstancesPage key={nonce} />} />
                        <Route path="/sync" element={<SyncPage key={nonce} />} />
                        <Route path="/logs" element={<LogsPage key={nonce} />} />
                        <Route path="/stats" element={<StatsPage key={nonce} />} />
                        <Route path="/text" element={<TextModelsPage key={nonce} />} />
                        <Route path="/debug" element={<DebugPage key={nonce} />} />
                        <Route path="/settings" element={<SettingsPage key={nonce} />} />
                    </Routes>
                    <CommandPalette
                        open={paletteOpen}
                        onClose={() => setPaletteOpen(false)}
                        routes={NAV.map(({ key, path, label }) => ({ key, path, label }))}
                    />
                </Layout.Content>
            </Layout>
        </Layout>
    );
}
