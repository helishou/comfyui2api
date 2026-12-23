import { prepareComfyPrompt } from "../src/comfyui/prompt-client.ts";
const name = encodeURIComponent("custom/H3 展开流.json");
const d = await (await fetch("http://127.0.0.1:8300/api/workflows/" + name)).json();
const t0 = performance.now();
try {
  const r = await prepareComfyPrompt({ comfyUrl: "http://127.0.0.1:8188", workflow: d.workflow, signal: new AbortController().signal });
  console.log("ok", r.compatibility, "ms", Math.round(performance.now()-t0));
} catch (e:any) { console.log("ERR", e?.message, "ms", Math.round(performance.now()-t0)); }
