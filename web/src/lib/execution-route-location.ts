import type { ExecutionRoute } from "../api.js";

export const TELA_NATIVE_MODEL = "tela-h3";
export const TELA_MAGI_MODEL = "tela-magi2";
const telaPresetId = /^tela-(?:h3|magi2)-preset-[a-f0-9]{24}$/;
const telaNativeModel = (id: string) => id === TELA_NATIVE_MODEL || id === TELA_MAGI_MODEL;

export const modelDetailPath = (id: string, omni = false) =>
    `/models?${new URLSearchParams({ ...(omni ? { tab: "omni" } : {}), model: id })}`;
export const nativeTelaDetailPath = (model = TELA_NATIVE_MODEL) => `/models?${new URLSearchParams({ native: model })}`;
export const telaPresetDetailPath = (id: string) => `/library?${new URLSearchParams({ engine: "tela", preset: id })}`;
export const workflowDetailPath = (name: string) => `/w/${encodeURIComponent(name)}`;

/** Links use recorded identities only. A missing registered model is never
 * substituted with today's similarly named model or default workflow. */
export function executionRouteDestinations(route: ExecutionRoute) {
    const workflow = route.engine === "tela"
        ? telaPresetId.test(route.workflowId) ? telaPresetDetailPath(route.workflowId)
            : telaNativeModel(route.workflowId) ? nativeTelaDetailPath(route.workflowId) : undefined
        : /^(?:custom\/)?[^\x00-\x1f\\/:*?"<>|]+\.json$/i.test(route.workflowId)
            ? workflowDetailPath(route.workflowId) : undefined;
    return {
        workflow,
        model: route.modelId ? modelDetailPath(route.modelId)
            : route.match === "direct" ? workflow : undefined,
    };
}
