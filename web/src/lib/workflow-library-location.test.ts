import { strict as assert } from "node:assert";
import { test } from "node:test";
import { libraryReturnPath, libraryViewQuery, readLibraryView, withLibraryReturn } from "./workflow-library-location.js";

test("return from workflow run or Tela try preserves the whole list view", () => {
    const view = new URLSearchParams({ q: "水墨 + A&B", engine: "tela", cap: "video", page: "2", sort: "title:ascend", tab: "sync" });
    for (const [path, name, value] of [["/w/test.json?tab=run", "tab", "run"], ["/try?model=tela%2Fid", "model", "tela/id"]]) {
        const target = new URL(withLibraryReturn(path, view), "http://example.test");
        assert.equal(target.searchParams.get(name), value);
        const back = new URL(libraryReturnPath(target.searchParams), "http://example.test");
        assert.equal(back.pathname, "/library");
        assert.equal(back.searchParams.has("tab"), false);
        assert.deepEqual(readLibraryView(back.searchParams), readLibraryView(view));
    }
});

test("runs sort key is accepted", () => {
    assert.deepEqual(readLibraryView(new URLSearchParams("sort=runs:descend")).sort, { key: "runs", order: "descend" });
    assert.deepEqual(readLibraryView(new URLSearchParams("sort=runs:ascend")).sort, { key: "runs", order: "ascend" });
    assert.equal(readLibraryView(new URLSearchParams("sort=fieldCount:descend")).sort, null);
});

test("bad route filters are ignored and external URLs are never returned", () => {
    const view = new URLSearchParams("page=1e2&cap=invalid&engine=invalid&sort=title%3Aascend%3Aextra");
    assert.equal(libraryViewQuery(view), "");
    assert.equal(readLibraryView(new URLSearchParams("page=9007199254740992")).page, 1);
    assert.equal(libraryReturnPath(new URLSearchParams({ fromLibrary: "https://other.test/?page=9&redirect=https://other.test" })), "/library");
    assert.equal(libraryReturnPath(new URLSearchParams()), "/library");
});
