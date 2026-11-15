import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// 发现本包全部 node:test 文件，避免手动清单漏测。
const require = createRequire(new URL("../package.json", import.meta.url));
// 前端纯函数测试（web/src/lib）也要跑：它们不引 React/antd，node 能直接跑，
// 把这些判定跟后端一起钉住，避免"UI 默认值"只在浏览器里才验得到。
const collect = (root) =>
    readdirSync(root, { recursive: true })
        .filter((file) => /\.test\.tsx?$/.test(file))
        .sort()
        .map((file) => resolve(root, file));
const tests = [...collect("src"), ...collect("web/src")];
if (!tests.length) throw new Error("没有发现测试文件");
const result = spawnSync(process.execPath, ["--import", pathToFileURL(require.resolve("tsx")).href, "--test", ...tests], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
