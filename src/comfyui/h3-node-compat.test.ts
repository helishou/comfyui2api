import assert from "node:assert/strict";
import { test } from "node:test";
import { formatComfyPromptErrorDetails, submitComfyPrompt } from "./prompt-client.js";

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
