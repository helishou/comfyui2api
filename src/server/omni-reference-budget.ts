import type { Engine } from "./engine.js";
import { workflowCapability, type EngineModelEntry } from "../models/registry.js";
import { isTelaPresetId } from "../workflows/tela-preset.js";
import { TELA_H3_MODEL } from "../runtime/tela-h3.js";
import { describeSlots } from "./route-inputs.js";

type CandidateBound =
    | { workflow: string; status: "verified"; max_images: number }
    | { workflow: string; status: "unverified"; reason: string };

/** A conservative upper bound on total pictures, NOT a route or a supported
 * request. Use all enabled candidates, including candidates whose exact mixed
 * media eligibility isn't known before submission. An unknown candidate must
 * never disappear from the union just because another candidate is readable. */
export async function omniReferenceBudget(engine: Engine, model: EngineModelEntry) {
    const ids = [...new Set((model.omni?.candidates ?? []).filter(c => c.enabled && c.workflow).map(c => c.workflow))];
    const candidates: CandidateBound[] = [];
    for (const workflow of ids) {
        const unknown = (reason: string) => candidates.push({ workflow, status: "unverified", reason });
        if (workflow === TELA_H3_MODEL || isTelaPresetId(workflow)) {
            // Tela exposes array fields, not a finite number of image slots.
            unknown("array_media_capacity_unknown");
            continue;
        }
        try {
            const detail = await engine.workflows.get(workflow);
            // A default empty config after a missing/invalid config isn't evidence.
            if (!engine.workflows.getConfig(workflow) || (detail.config.runTarget && detail.config.runTarget !== "local")
                || workflowCapability(detail.workflow, detail.config.outputNodes) !== "video") {
                unknown("workflow_media_contract_unknown"); continue;
            }
            const { cap, slots, fields } = describeSlots(detail);
            const declared = [...cap.images, ...cap.videos, ...cap.audios];
            if (new Set(declared).size !== declared.length || slots.size !== declared.length
                || declared.some(id => typeof id !== "string" || !id.trim() || fields.filter(f => f.id === id).length !== 1)) {
                unknown("ambiguous_media_slots"); continue;
            }
            // The actual router can quantify only named scalar slots. A declared
            // media field that the graph cannot classify has no reliable numeric bound.
            if (fields.some(f => ["image", "video", "audio"].includes(f.type) && !slots.has(f.id))) {
                unknown("unresolved_media_slot"); continue;
            }
            // Count all image slots, even anchors. This overestimates ordinary
            // reference capacity when some slots are reserved for frame roles,
            // but cannot reject a possible route on that basis.
            candidates.push({ workflow, status: "verified", max_images: cap.images.length });
        } catch {
            unknown("workflow_media_contract_unknown");
        }
    }
    const complete = candidates.length > 0 && candidates.every(c => c.status === "verified");
    return {
        version: 1, scope: "enabled_candidates_total_image_upper_bound", status: complete ? "verified" : "unverified", candidates,
        ...(complete ? { max_images: Math.max(...candidates.map(c => c.status === "verified" ? c.max_images : 0)) } : {}),
    };
}
