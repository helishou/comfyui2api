import React from "react";
import { createRoot } from "react-dom/client";
import { App as AntApp, ConfigProvider, theme } from "antd";
import zhCN from "antd/locale/zh_CN";
import { BrowserRouter } from "react-router-dom";

import { App } from "./App";
import "./styles.css";

createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
        <ConfigProvider locale={zhCN} theme={{ algorithm: theme.darkAlgorithm, token: { colorPrimary: "#5aa9ff", borderRadius: 6 } }}>
            <AntApp>
                <BrowserRouter>
                    <App />
                </BrowserRouter>
            </AntApp>
        </ConfigProvider>
    </React.StrictMode>,
);
