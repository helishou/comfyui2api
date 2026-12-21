import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryRouter } from "react-router-dom";
import { findTaskView, isOutputGalleryPath, OUTPUT_GALLERY_PATH, TASK_VIEWS } from "./task-views";

test("legacy task and log bookmarks, including a trailing slash, select the right task view", () => {
    assert.equal(findTaskView("/tasks/")?.label, "任务队列");
    assert.equal(findTaskView("/logs")?.label, "生成日志");
    assert.equal(findTaskView("/LOGS/")?.label, "生成日志");
    assert.equal(findTaskView(OUTPUT_GALLERY_PATH), undefined);
    assert.equal(isOutputGalleryPath(OUTPUT_GALLERY_PATH), true);
    assert.equal(isOutputGalleryPath("/TASKS/GALLERY/"), true);
    assert.equal(isOutputGalleryPath("/tasks/gallery/unknown"), false);
    for (const path of ["/", "/stats", "/tasks-old", "/logs/backups", "/tasks/gallery/unknown"]) {
        assert.equal(findTaskView(path), undefined, path);
    }
});

test("task view navigation retains the original log bookmark on Back and Forward", async () => {
    const router = createMemoryRouter([...TASK_VIEWS.map(({ path }) => ({ path, id: path })), { path: OUTPUT_GALLERY_PATH, id: "output-gallery" }], {
        initialEntries: ["/logs/?source=old#last"],
    });
    try {
        assert.equal(router.state.matches.at(-1)?.route.id, "/logs");
        await router.navigate("/tasks");
        await router.navigate(OUTPUT_GALLERY_PATH);
        assert.equal(router.state.matches.at(-1)?.route.id, "output-gallery");
        await router.navigate(-1);
        assert.equal(router.state.matches.at(-1)?.route.id, "/tasks");
        await router.navigate(-1);
        assert.equal(router.state.location.search + router.state.location.hash, "?source=old#last");
        assert.equal(router.state.matches.at(-1)?.route.id, "/logs");
        await router.navigate(1);
        assert.equal(router.state.matches.at(-1)?.route.id, "/tasks");
    } finally {
        router.dispose();
    }
});
