/**
 * 引擎自托管控制台（单文件，无构建、无框架）。
 *
 * 页面只调本服务的 `/api/*` 与 `/v1/*`——它跟画布前端没有任何代码依赖，
 * 这也是"页面分离"的落点：引擎的库由引擎自己管，画布只负责画布。
 */
export const CONSOLE_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Media2API · 媒体生成网关</title>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  :root { color-scheme: dark; --bg:#111318; --panel:#181b22; --line:#2a2f3a; --text:#e6e9ef; --muted:#8d95a5; --accent:#5aa9ff; --ok:#43c383; --bad:#ff6b6b; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:14px/1.5 "Segoe UI", "Noto Sans SC", system-ui, sans-serif; }
  header { display:flex; gap:12px; align-items:center; padding:12px 16px; border-bottom:1px solid var(--line); position:sticky; top:0; background:var(--bg); z-index:2; }
  header h1 { font-size:15px; margin:0; font-weight:600; white-space:nowrap; }
  header > * { flex-shrink:0; }
  header label { white-space:nowrap; }
  header button, header input { white-space:nowrap; }
  header .spacer { flex:1 1 auto; min-width:8px; }
  #health { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
  input, select, textarea, button { font:inherit; color:inherit; background:var(--panel); border:1px solid var(--line); border-radius:6px; padding:5px 8px; }
  button { cursor:pointer; }
  button.primary { border-color:var(--accent); color:var(--accent); }
  button:disabled { opacity:.5; cursor:not-allowed; }
  main { display:grid; grid-template-columns: 260px 1fr; gap:12px; padding:12px 16px; align-items:start; }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:8px; }
  .panel h2 { font-size:12px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin:0; padding:10px 12px; border-bottom:1px solid var(--line); }
  #list { max-height:calc(100vh - 200px); overflow:auto; }
  #list .item { padding:7px 12px; cursor:pointer; border-bottom:1px solid #20242c; display:flex; gap:6px; align-items:center; }
  #list .item:hover { background:#1e222b; }
  #list .item.active { background:#223047; }
  #list .item .name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .tag { font-size:10px; color:var(--muted); border:1px solid var(--line); border-radius:4px; padding:0 4px; }
  .body { padding:12px; display:grid; gap:10px; }
  .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  .row > label { color:var(--muted); min-width:72px; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:left; padding:5px 6px; border-bottom:1px solid #20242c; vertical-align:top; }
  th { color:var(--muted); font-weight:500; font-size:12px; }
  td input { width:100%; }
  .muted { color:var(--muted); }
  .ok { color:var(--ok); } .bad { color:var(--bad); }
  #tasks { margin:0 16px 16px; }
  #tasks .body { max-height:240px; overflow:auto; }
  a { color:var(--accent); }
  pre { margin:0; background:#0d0f13; border:1px solid var(--line); border-radius:6px; padding:8px; max-height:180px; overflow:auto; font-size:12px; }
</style>
</head>
<body>
<header>
  <h1>Media2API · 媒体生成网关</h1>
  <span class="muted" id="health">连接中…</span>
  <span class="spacer"></span>
  <label class="muted">令牌</label>
  <input id="token" type="password" placeholder="COMFYUI2API_TOKEN（可留空）" style="width:240px" />
  <button id="refresh">刷新</button>
</header>

<main>
  <section class="panel">
    <h2>工作流库</h2>
    <div id="list"></div>
  </section>

  <section class="panel">
    <h2 id="detail-title">选一个工作流</h2>
    <div class="body" id="detail"><p class="muted">左侧列表里点一个。</p></div>
  </section>
</main>

<section class="panel" id="tasks">
  <h2>最近任务</h2>
  <div class="body" id="task-list"><p class="muted">—</p></div>
</section>

<script>
const state = { name: null, detail: null, timer: null };
const tokenInput = document.getElementById("token");
tokenInput.value = localStorage.getItem("comfyui2api-token") || "";
tokenInput.addEventListener("change", () => { localStorage.setItem("comfyui2api-token", tokenInput.value.trim()); loadList(); loadTasks(); });

function headers(json) {
  const token = tokenInput.value.trim();
  return { ...(json ? { "content-type": "application/json" } : {}), ...(token ? { authorization: "Bearer " + token } : {}) };
}
async function api(path, init = {}) {
  const response = await fetch(path, { ...init, headers: { ...headers(Boolean(init.body)), ...(init.headers || {}) } });
  const text = await response.text();
  let body = text;
  try { body = JSON.parse(text); } catch {}
  if (!response.ok) throw new Error((body && body.error && body.error.message) || text || response.status);
  return body;
}
function esc(value) { return String(value ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

async function loadHealth() {
  try {
    const health = await api("/health");
    document.getElementById("health").innerHTML = 'ComfyUI <span class="ok">' + esc(health.comfyui) + "</span> · 数据目录 " + esc(health.data_dir);
  } catch (error) {
    document.getElementById("health").innerHTML = '<span class="bad">' + esc(error.message) + "</span>";
  }
}

async function loadList() {
  const list = document.getElementById("list");
  try {
    const data = await api("/api/workflows");
    if (!data.data.length) { list.innerHTML = '<p class="muted" style="padding:10px 12px">库里还没有工作流。把 JSON 放进数据目录的 workflows/ 后刷新。</p>'; return; }
    list.innerHTML = data.data.map((item) =>
      '<div class="item' + (item.name === state.name ? " active" : "") + '" data-name="' + esc(item.name) + '">' +
      '<span class="name">' + esc(item.title || item.name) + "</span>" +
      "</div>").join("");
    for (const node of list.querySelectorAll(".item")) {
      node.onclick = () => openWorkflow(node.dataset.name);
    }
  } catch (error) {
    list.innerHTML = '<p class="bad" style="padding:10px 12px">' + esc(error.message) + "</p>";
  }
}

async function openWorkflow(name) {
  state.name = name;
  await loadList();
  const title = document.getElementById("detail-title");
  const detail = document.getElementById("detail");
  title.textContent = name;
  detail.innerHTML = '<p class="muted">读取中…</p>';
  try {
    const data = await api("/api/workflows/" + encodeURIComponent(name));
    state.detail = data;
    renderDetail(data);
  } catch (error) {
    detail.innerHTML = '<p class="bad">' + esc(error.message) + "</p>";
  }
}

function renderDetail(data) {
  const config = data.config || { fields: [] };
  const fields = config.fields || [];
  document.getElementById("detail").innerHTML =
    '<div class="row"><label>标题</label><input id="c-title" value="' + esc(config.title) + '" style="flex:1" />' +
    '<label>运行位置</label><select id="c-target">' + ["local", "cloud", "hybrid"].map((value) =>
      '<option value="' + value + '"' + ((config.runTarget || "local") === value ? " selected" : "") + ">" + value + "</option>").join("") +
    "</select></div>" +
    '<div class="row"><label>输出节点</label><input id="c-outputs" placeholder="留空=不过滤，逗号分隔" value="' +
      esc((config.outputNodes || []).join(",")) + '" style="flex:1" />' +
      '<label>时长节点</label><input id="c-duration" placeholder="nodeId:input:seconds|frames" value="' +
      esc(config.durationTarget ? config.durationTarget.nodeId + ":" + config.durationTarget.input + ":" + config.durationTarget.unit : "") + '" style="width:220px" />' +
    "</div>" +
    '<div class="row"><button class="primary" id="save">保存配置</button><span class="muted" id="save-note"></span></div>' +
    "<table><thead><tr><th style='width:22%'>字段</th><th style='width:14%'>类型</th><th>节点.输入</th><th style='width:22%'>默认值</th></tr></thead><tbody>" +
    (fields.length ? fields.map((field, index) =>
      "<tr><td>" + esc(field.name || field.id) + (field.isPrompt ? ' <span class="tag">提示词</span>' : "") + "</td><td>" + esc(field.type) +
      "</td><td class='muted'>" + esc(field.node) + "." + esc(field.input) + "</td><td><input data-field='" + index + "' value='" +
      esc(typeof field.default === "object" ? JSON.stringify(field.default) : field.default) + "' /></td></tr>").join("")
      : '<tr><td colspan="4" class="muted">这个工作流没有声明字段。</td></tr>') +
    "</tbody></table>" +
    '<div class="row"><label>运行</label><input id="run-prompt" placeholder="prompt（会写进 isPrompt 字段）" style="flex:1" />' +
      '<button class="primary" id="run">跑一次</button><span class="muted" id="run-note"></span></div>' +
    "<details><summary class='muted'>工作流 JSON（前 2000 字符）</summary><pre>" + esc(JSON.stringify(data.workflow).slice(0, 2000)) + "</pre></details>";

  document.getElementById("save").onclick = () => saveConfig(config, fields);
  document.getElementById("run").onclick = () => runOnce(fields);
}

function readConfig(config, fields) {
  const next = JSON.parse(JSON.stringify(config));
  next.title = document.getElementById("c-title").value.trim() || next.title || "";
  next.runTarget = document.getElementById("c-target").value;
  const outputs = document.getElementById("c-outputs").value.split(",").map((value) => value.trim()).filter(Boolean);
  next.outputNodes = outputs;
  const duration = document.getElementById("c-duration").value.trim();
  if (!duration) next.durationTarget = null;
  else {
    const [nodeId, input, unit] = duration.split(":");
    if (!nodeId || !input || !["seconds", "frames"].includes(unit)) throw new Error("时长节点格式应为 nodeId:input:seconds|frames");
    next.durationTarget = { nodeId, input, unit };
  }
  for (const input of document.querySelectorAll("input[data-field]")) {
    const field = next.fields[Number(input.dataset.field)];
    if (!field) continue;
    const raw = input.value;
    if (field.type === "number" || field.type === "slider") field.default = raw === "" ? undefined : Number(raw);
    else if (field.type === "boolean") field.default = raw === "true";
    else field.default = raw;
  }
  return next;
}

async function saveConfig(config, fields) {
  const note = document.getElementById("save-note");
  try {
    const next = readConfig(config, fields);
    await api("/api/workflows/" + encodeURIComponent(state.name) + "/config", { method: "PUT", body: JSON.stringify(next) });
    note.innerHTML = '<span class="ok">已保存</span>';
    state.detail.config = next;
  } catch (error) {
    note.innerHTML = '<span class="bad">' + esc(error.message) + "</span>";
  }
}

async function runOnce(fields) {
  const note = document.getElementById("run-note");
  try {
    const values = {};
    for (const input of document.querySelectorAll("input[data-field]")) {
      const field = fields[Number(input.dataset.field)];
      if (field && input.value !== "") values[field.id] = input.value;
    }
    const prompt = document.getElementById("run-prompt").value;
    const promptField = fields.find((field) => field.isPrompt);
    if (prompt && promptField) values[promptField.id] = prompt;
    note.innerHTML = '<span class="muted">提交中…</span>';
    const started = await api("/api/workflows/" + encodeURIComponent(state.name) + "/run", { method: "POST", body: JSON.stringify({ fields: values }) });
    note.innerHTML = '已提交 <span class="muted">' + esc(started.taskId) + "</span>";
    loadTasks();
  } catch (error) {
    note.innerHTML = '<span class="bad">' + esc(error.message) + "</span>";
  }
}

async function loadTasks() {
  const list = document.getElementById("task-list");
  try {
    const data = await api("/api/runs?limit=20");
    if (!data.data.length) { list.innerHTML = '<p class="muted">还没有任务。</p>'; return; }
    list.innerHTML = "<table><thead><tr><th>任务</th><th>模型 / 工作流</th><th>状态</th><th>进度</th><th>日志</th><th>产物</th><th></th></tr></thead><tbody>" +
      data.data.map((task) => {
        const cls = task.status === "succeeded" ? "ok" : ["failed", "cancelled"].includes(task.status) ? "bad" : "muted";
        const media = (task.previewOutputs || []).filter((item) => /^\/media\//.test(item.url)).map((item) => '<a href="' + esc(item.url) + '" target="_blank" rel="noreferrer">下载</a>').join(" ");
        return "<tr><td class='muted'>" + esc((task.runtimeTaskId || task.logId || task.id).slice(0, 8)) + "</td><td>" + esc(task.model || task.workflow || "-") +
          "</td><td class='" + cls + "'>" + esc(task.status) + "</td><td>" + (task.progress == null ? "-" : Math.round(task.progress * 100) + "%") +
          "</td><td>" + (task.logCount || "-") + "</td><td>" + (media || "-") +
          "</td><td>" + (task.canCancel && task.taskId ? '<button data-cancel="' + esc(task.taskId) + '">取消</button>' : "") + "</td></tr>";
      }).join("") + "</tbody></table>";
    for (const button of list.querySelectorAll("button[data-cancel]")) {
      button.onclick = async () => {
        await api("/api/tasks/" + encodeURIComponent(button.dataset.cancel) + "/cancel", { method: "POST" }).catch(() => undefined);
        loadTasks();
      };
    }
  } catch (error) {
    list.innerHTML = '<p class="bad">' + esc(error.message) + "</p>";
  }
}

document.getElementById("refresh").onclick = () => { loadHealth(); loadList(); loadTasks(); };
loadHealth();
loadList();
loadTasks();
state.timer = setInterval(loadTasks, 3000);
</script>
</body>
</html>`;
