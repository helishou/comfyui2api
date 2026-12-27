import { lazy, Suspense, useEffect, useState } from "react";
import { App as AntApp, Button, Input, Layout, Menu, Popover, Space, Spin, Switch, Typography } from "antd";
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import {
    ApiOutlined,
    BarChartOutlined,
    BugOutlined,
    CloudServerOutlined,
    DashboardOutlined,
    ClusterOutlined,
    ControlOutlined,
    DatabaseOutlined,
    ExperimentOutlined,
    MenuFoldOutlined,
    PictureOutlined,
    MenuUnfoldOutlined,
    MessageOutlined,
    ReloadOutlined,
    SearchOutlined,
    SettingOutlined,
    ThunderboltOutlined,
} from "@ant-design/icons";

import { api, getToken, setToken } from "./api";
import { LocalEngineQuickControls } from "./components/LocalEngineQuickControls";
import { CommandPalette } from "./components/CommandPalette";
import { resetAllTableWidths } from "./hooks/use-table-preferences";
import { legacyHistoryLocation, isTaskHistoryPath, isOutputGalleryPath, OUTPUT_GALLERY_PATH, LEGACY_LOGS_PATH, TASKS_PATH } from "./lib/task-views";

// Keep the shell interactive while the selected page loads.
const DashboardPage = lazy(() => import("./pages/DashboardPage").then(module => ({ default: module.DashboardPage })));
const LibraryPage = lazy(() => import("./pages/LibraryPage").then(module => ({ default: module.LibraryPage })));
const WorkflowPage = lazy(() => import("./pages/WorkflowPage").then(module => ({ default: module.WorkflowPage })));
const TasksPage = lazy(() => import("./pages/TasksPage").then(module => ({ default: module.TasksPage })));
const RunningHubPage = lazy(() => import("./pages/RunningHubPage").then(module => ({ default: module.RunningHubPage })));
const DebugPage = lazy(() => import("./pages/DebugPage").then(module => ({ default: module.DebugPage })));
const PlaygroundPage = lazy(() => import("./pages/PlaygroundPage").then(module => ({ default: module.PlaygroundPage })));
const TextModelsPage = lazy(() => import("./pages/TextModelsPage").then(module => ({ default: module.TextModelsPage })));
const InstancesPage = lazy(() => import("./pages/InstancesPage").then(module => ({ default: module.InstancesPage })));
const StatsPage = lazy(() => import("./pages/StatsPage").then(module => ({ default: module.StatsPage })));
const ModelsPage = lazy(() => import("./pages/ModelsPage").then(module => ({ default: module.ModelsPage })));
const SettingsPage = lazy(() => import("./pages/SettingsPage").then(module => ({ default: module.SettingsPage })));
const OutputGalleryPage = lazy(() => import("./pages/OutputGalleryPage"));

const NAV = [
    { key: "overview", path: "/", icon: <DashboardOutlined />, label: "总览", group: "概览" },
    { key: "library", path: "/library", icon: <DatabaseOutlined />, label: "工作流库", group: "工作台" },
    { key: "try", path: "/try", icon: <ExperimentOutlined />, label: "试用", group: "工作台" },
    { key: "tasks", path: "/tasks", icon: <ThunderboltOutlined />, label: "任务", group: "工作台" },
    { key: "output-gallery", path: OUTPUT_GALLERY_PATH, icon: <PictureOutlined />, label: "输出图库", group: "工作台" },
    { key: "stats", path: "/stats", icon: <BarChartOutlined />, label: "统计", group: "工作台" },
    { key: "models", path: "/models", icon: <ClusterOutlined />, label: "模型", group: "模型与资源" },
    { key: "text", path: "/text", icon: <MessageOutlined />, label: "文字模型", group: "模型与资源" },
    { key: "runninghub", path: "/runninghub", icon: <CloudServerOutlined />, label: "RunningHub", group: "模型与资源" },
    { key: "instances", path: "/instances", icon: <ApiOutlined />, label: "实例", group: "系统" },
    { key: "debug", path: "/debug", icon: <BugOutlined />, label: "调试", group: "系统" },
    { key: "settings", path: "/settings", icon: <ControlOutlined />, label: "杂项设置", group: "系统" },
];

// Keep each destination discoverable in global search without duplicating the sidebar.
const PALETTE_ROUTES = [
    ...NAV.map(({ key, path, label }) => ({ key, path, label })),
    { key: "omni", path: "/models?tab=omni", label: "全能模型" },
    { key: "sync", path: "/library?tab=sync", label: "同步对比" },
];

const NAV_GROUPS = [...new Set(NAV.map((item) => item.group))];
const ACTIVE_RUNS_POLL_MS = 4000;

/** 侧边栏菜单独立订阅进行中任务数：数字变化只重渲染菜单，不带动主内容区。 */
function EngineNavMenu({
    active, collapsed, revision, onCloseMobile, onNavigate,
}: {
    active: string;
    collapsed: boolean;
    revision: number;
    onCloseMobile: () => void;
    onNavigate: (path: string) => void;
}) {
    const [activeRuns, setActiveRuns] = useState<number | null>(null);

    useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        let disposed = false;
        const load = () => {
            if (disposed || document.hidden) return;
            api.runs({ status: "active", limit: 1 }, controller.signal)
                .then((result) => { if (!disposed) setActiveRuns(result.total); })
                .catch(() => { if (!disposed) setActiveRuns(null); });
        };
        const schedule = () => { timer = setTimeout(() => { load(); schedule(); }, ACTIVE_RUNS_POLL_MS); };
        const onVisible = () => { if (!document.hidden) load(); };
        load();
        schedule();
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            disposed = true;
            controller.abort();
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [revision]);

    return (
        <Menu
            mode="inline"
            selectedKeys={[active]}
            items={NAV_GROUPS.map((group) => ({
                type: "group" as const,
                label: group,
                children: NAV.filter((item) => item.group === group).map((item) => ({
                    key: item.key,
                    icon: item.key === "tasks" && collapsed && activeRuns !== null && activeRuns > 0 ? (
                        <span className="nav-icon-count">
                            {item.icon}
                            <span className="nav-icon-count__badge">{activeRuns}</span>
                        </span>
                    ) : item.icon,
                    label: (
                        <Link to={item.path} aria-current={active === item.key ? "page" : undefined} onClick={onCloseMobile}>
                            {item.label}
                            {item.key === "tasks" ? (
                                <span
                                    className={`nav-run-count${activeRuns ? " nav-run-count--active" : ""}`}
                                    title="进行中任务数（运行中 / 排队中）"
                                    aria-label={`进行中任务 ${activeRuns ?? 0} 个`}
                                >
                                    {activeRuns ?? "–"}
                                </span>
                            ) : null}
                        </Link>
                    ),
                })),
            }))}
            onClick={({ key, domEvent }) => {
                // The actual Link handles pointer, modifier and keyboard activation itself.
                // Only navigate when the menu item (padding or keyboard focus) was the target.
                if (domEvent.defaultPrevented || (domEvent.target instanceof Element && domEvent.target.closest("a"))) return;
                const path = NAV.find((item) => item.key === key)?.path;
                if (path) onNavigate(path);
            }}
        />
    );
}

export function App() {
    const { message } = AntApp.useApp();
    const location = useLocation();
    const navigate = useNavigate();
    const [tokenDraft, setTokenDraft] = useState(getToken());
    const [health, setHealth] = useState<{ comfyui: string; data_dir: string; stale?: boolean } | null>(null);
    const [healthError, setHealthError] = useState("");
    const [nonce, setNonce] = useState(0);
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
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

    useEffect(() => { setMobileNavOpen(false); }, [location.pathname]);

    useEffect(() => {
        if (!mobileNavOpen) return;
        const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setMobileNavOpen(false); };
        window.addEventListener("keydown", closeOnEscape);
        return () => window.removeEventListener("keydown", closeOnEscape);
    }, [mobileNavOpen]);

    const active = isOutputGalleryPath(location.pathname)
        ? "output-gallery"
        : isTaskHistoryPath(location.pathname)
        ? "tasks"
        : location.pathname.startsWith("/w/")
        ? "library"
        : NAV.find((item) => (item.path === "/" ? location.pathname === "/" : location.pathname.startsWith(item.path)))?.key ?? "overview";
    const applyToken = () => {
        setToken(tokenDraft);
        setNonce((value) => value + 1);
    };

    return (
        <Layout className="engine-shell">
            <Layout.Header className="engine-header">
                <Button className="engine-desktop-nav-toggle" aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"}
                    type="text"
                    icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
                    title={collapsed ? "展开侧边栏" : "收起侧边栏"}
                    onClick={() => setCollapsed((value) => !value)}
                />
                <Button className="engine-mobile-nav-toggle" type="text" icon={<MenuUnfoldOutlined />} aria-label="打开菜单"
                    aria-expanded={mobileNavOpen} aria-controls="engine-navigation" onClick={() => setMobileNavOpen((value) => !value)} />
                <div className="brand">
                    <span className="brand-mark" aria-hidden />
                    <span className="brand-text">
                        <span className="brand-name">Media2API</span>
                        <span className="brand-sub">媒体生成网关</span>
                    </span>
                </div>
                <span className={`status-pill ${health ? "" : "off"}`} title={healthError || undefined}>
                    <span className="dot" />
                    {health ? <>网关在线</> : healthError ? `连接失败` : "连接中…"}
                </span>
                <span className="grow" />
                <LocalEngineQuickControls revision={nonce} onOpenTokenSettings={() => setSettingsOpen(true)} />
                <div className="header-actions">
                    <Button type="text" icon={<SearchOutlined />} aria-label="全局搜索" title="全局搜索（Ctrl/⌘+K）" onClick={() => setPaletteOpen(true)} />
                    <Popover
                        trigger="click"
                        open={settingsOpen}
                        onOpenChange={setSettingsOpen}
                        placement="bottomRight"
                        title="接口设置"
                        content={
                            <div style={{ width: "min(340px, calc(100vw - 56px))", display: "flex", flexDirection: "column", gap: 10 }}>
                                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                    此处仅保存浏览器调用接口时使用的令牌。启动本机引擎还需要在 Media2API 网关服务端配置同一令牌。
                                </Typography.Text>
                                <Input.Password
                                    placeholder="服务端已配置的控制台令牌"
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
                        <Button type="text" icon={<SettingOutlined />} aria-label="接口设置" />
                    </Popover>
                    <Button
                        type="text"
                        icon={<ReloadOutlined />}
                        aria-label="刷新页面"
                        title="刷新"
                        onClick={() => {
                            applyToken();
                            message.success("已刷新");
                        }}
                    />
                </div>
            </Layout.Header>
            <Layout>
                {mobileNavOpen && <button type="button" className="engine-nav-scrim" onClick={() => setMobileNavOpen(false)} aria-label="关闭菜单" tabIndex={-1} />}
                <Layout.Sider id="engine-navigation" className="engine-sider" data-mobile-open={mobileNavOpen} width={196} collapsedWidth={56} collapsed={collapsed && !mobileNavOpen} theme="dark">
                    <EngineNavMenu
                        active={active}
                        collapsed={collapsed && !mobileNavOpen}
                        revision={nonce}
                        onCloseMobile={() => setMobileNavOpen(false)}
                        onNavigate={navigate}
                    />
                </Layout.Sider>
                <Layout.Content className="engine-content">
                    {health?.stale ? (
                        <div className="build-strip" role="status">
                            <span className="build-strip__dot" />
                            <span>服务端在跑旧构建，页面可能不是最新</span>
                            <code>npm run dev:local</code>
                            <span className="grow" />
                            <Button size="small" type="text" onClick={() => setNonce((value) => value + 1)}>
                                重新检测
                            </Button>
                        </div>
                    ) : null}
                    <Suspense fallback={<div className="engine-page" role="status" aria-live="polite"><Space><Spin size="small" />正在打开页面…</Space></div>}>
                    <Routes>
                        <Route path="/" element={<DashboardPage key={nonce} />} />
                        <Route path="/library" element={<LibraryPage key={nonce} />} />
                        <Route path="/w/:name" element={<WorkflowPage key={nonce} />} />
                        <Route path="/try" element={<PlaygroundPage key={nonce} />} />
                        <Route path="/models" element={<ModelsPage key={nonce} />} />
                        <Route path="/omni" element={<Navigate replace to="/models?tab=omni" />} />
                        <Route path={TASKS_PATH} element={<TasksPage key={nonce} />} />
                        <Route path={LEGACY_LOGS_PATH} element={<Navigate replace to={legacyHistoryLocation(location)} />} />
                        <Route path={OUTPUT_GALLERY_PATH} element={<OutputGalleryPage key={nonce} />} />
                        <Route path="/runninghub" element={<RunningHubPage key={nonce} />} />
                        <Route path="/instances" element={<InstancesPage key={nonce} onOpenTokenSettings={() => setSettingsOpen(true)} />} />
                        <Route path="/sync" element={<Navigate to="/library?tab=sync" replace />} />
                        <Route path="/stats" element={<StatsPage key={nonce} />} />
                        <Route path="/text" element={<TextModelsPage key={nonce} />} />
                        <Route path="/debug" element={<DebugPage key={nonce} />} />
                        <Route path="/settings" element={<SettingsPage key={nonce} />} />
                    </Routes>
                    </Suspense>
                    <CommandPalette
                        open={paletteOpen}
                        onClose={() => setPaletteOpen(false)}
                        routes={PALETTE_ROUTES}
                    />
                </Layout.Content>
            </Layout>
        </Layout>
    );
}
