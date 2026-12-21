import { matchPath } from "react-router-dom";

export const TASKS_PATH = "/tasks";
export const LEGACY_LOGS_PATH = "/logs";
export const OUTPUT_GALLERY_PATH = "/tasks/gallery";

export function isTaskHistoryPath(pathname: string) {
    return [TASKS_PATH, LEGACY_LOGS_PATH].some((path) => matchPath(path, pathname));
}

export function isOutputGalleryPath(pathname: string) {
    return matchPath(OUTPUT_GALLERY_PATH, pathname) !== null;
}

export function runDetailPath(id: string, logId?: string) {
    return `${TASKS_PATH}?${new URLSearchParams({ run: id, ...(logId ? { log: logId } : {}) })}`;
}

/** Canonicalize the old URL without dropping a shared row link, query, or anchor. */
export function legacyHistoryLocation(location: { search: string; hash: string }) {
    return { pathname: TASKS_PATH, search: location.search, hash: location.hash };
}
