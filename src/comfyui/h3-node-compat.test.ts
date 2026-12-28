import assert from "node:assert/strict";
import { test } from "node:test";
import { formatComfyPromptErrorDetails, resolveExpandedH3Nodes, submitComfyPrompt } from "./prompt-client.js";

test("单段图无 nf_start 时按实际目录适配限边节点，保留连接和原始工作流", async () => {
    const old = "NanFengH3LimitImageLongEdgeV15", current = "NanFengH3LimitImageLongEdgeV17";
    const inputs = { image: ["201", 0], max_long_edge: 1024 };
    const workflow = { "210": { class_type: old, inputs }, "211": { class_type: old, inputs } };
    const options = { workflow, comfyUrl: "http://localhost", signal: new AbortController().signal };
    const info = { input: { required: { image: ["IMAGE"], max_long_edge: ["INT"] } }, output: ["IMAGE"] };
    const result = await resolveExpandedH3Nodes(options, { [current]: info });
    for (const node of Object.values(result)) assert.deepEqual(node, { class_type: current, inputs });
    assert.equal(workflow["210"].class_type, old);
    assert.equal(await resolveExpandedH3Nodes(options, { [old]: info, [current]: info }), workflow);
    await assert.rejects(resolveExpandedH3Nodes(options, {}), /未提供必需节点/);
});

test("expanded H3 uses installed release nodes without mutating the stored graph", async t => {
    const workflow = { nf_start: { class_type: "NanFengH3ReleaseAtStartV15", inputs: { keep_loader_cache: true, unet_name: "m" } } };
    let version = "V17";
    const posted: typeof workflow[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        if (url.endsWith("/prompt")) {
            posted.push(JSON.parse(String(init.body)).prompt);
            return Response.json({ prompt_id: "ok" });
        }
        const name = url.split("/").at(-1)!;
        return Response.json(name.endsWith(version) ? { [name]: { input: { required: { unet_name: [] } } } } : {});
    });
    const submit = () => submitComfyPrompt({ workflow, clientId: "test", comfyUrl: "http://localhost", signal: new AbortController().signal });
    await submit();
    assert.deepEqual(posted[0].nf_start, { class_type: "NanFengH3ReleaseAtStartV17", inputs: { unet_name: "m" } });
    version = "V15";
    await submit();
    assert.deepEqual(posted[1], workflow);
    version = "missing";
    await assert.rejects(submit, /NanFengH3ReleaseAtStartV17/);
    assert.equal(posted.length, 2);
});

test("empty node_errors does not hide a missing ComfyUI class", () => {
    const details = formatComfyPromptErrorDetails(JSON.stringify({ node_errors: {}, error: {
        type: "missing_node_type", extra_info: { node_id: "nf_start", class_type: "NanFengH3ReleaseAtStartV15" },
    } }));
    assert.match(details, /NanFengH3ReleaseAtStartV15.*nf_start/);
});
