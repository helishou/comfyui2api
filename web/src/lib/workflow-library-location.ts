import type { SortState } from "./table-sort.js";
import type { LibraryCapability, LibraryEngine } from "./workflow-library.js";

const capabilities = ["all", "image", "video", "audio", "text", "workflow"] as const;
const engines = ["all", "comfyui", "tela"] as const;
const sortableKeys = ["title", "name", "capability", "runTarget", "fieldCount"] as const;

export function readLibraryView(params: URLSearchParams) {
    const rawPage = params.get("page") ?? "";
    const numericPage = Number(rawPage);
    const page = /^[1-9]\d*$/.test(rawPage) && Number.isSafeInteger(numericPage) ? numericPage : 1;
    const [key, order, extra] = (params.get("sort") ?? "").split(":");
    const sortKey = sortableKeys.find(candidate => candidate === key);
    const sort: SortState = sortKey && extra === undefined && (order === "descend" || order === "ascend")
        ? { key: sortKey, order } : null;
    const capability: LibraryCapability = capabilities.find(value => value === params.get("cap")) ?? "all";
    const engine: LibraryEngine = engines.find(value => value === params.get("engine")) ?? "all";
    return { keyword: params.get("q") ?? "", engine, capability, page, sort };
}

export function libraryViewQuery(params: URLSearchParams): string {
    const view = readLibraryView(params);
    const clean = new URLSearchParams();
    if (view.keyword) clean.set("q", view.keyword);
    if (view.engine !== "all") clean.set("engine", view.engine);
    if (view.capability !== "all") clean.set("cap", view.capability);
    if (view.page > 1) clean.set("page", String(view.page));
    if (view.sort) clean.set("sort", `${view.sort.key}:${view.sort.order}`);
    return clean.toString();
}

export function withLibraryReturn(path: string, params: URLSearchParams): string {
    const query = libraryViewQuery(params);
    const returnPart = new URLSearchParams({ fromLibrary: query });
    return path + (path.includes("?") ? "&" : "?") + returnPart.toString();
}

/** The input is a query, never a redirect URL. */
export function libraryReturnPath(params: URLSearchParams): string {
    const query = libraryViewQuery(new URLSearchParams(params.get("fromLibrary") ?? ""));
    return query ? `/library?${query}` : "/library";
}
