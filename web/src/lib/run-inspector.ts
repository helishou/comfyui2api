import type { RunDetail } from "../api";
import { diagnosticText, type RunEvent } from "./run-diagnostics";
import { describeEvent } from "./run-event-view";

const text = (value: unknown) => typeof value === "string" ? diagnosticText(value) : undefined;
const record = (value:unknown):Record<string,unknown>|undefined => value && typeof value==="object" && !Array.isArray(value)?value as Record<string,unknown>:undefined;
export function parserReport(detail: Pick<RunDetail,"task"|"logs">, log?: RunDetail["logs"][number]) {
    // Never use a task-wide parser receipt for a specifically selected historical log.
    const raw = log ? record(log.params?.llm) : record(detail.task?.events?.filter(event=>event.type==="llm_preparse").at(-1)?.payload);
    if (!raw) return undefined;
    return { before:text(raw.promptBefore),after:text(raw.promptAfter ?? raw.prompt),model:text(raw.model),format:text(raw.promptFormat),
        error:text(raw.error),notes:text(raw.notes),ms:typeof raw.ms==="number"&&Number.isFinite(raw.ms)&&raw.ms>=0?raw.ms:undefined,cached:raw.cached===true,params:record(raw.parsedParams??raw.params) };
}

/** Scope prompt switching to the selected receipt. Stored task/log prompts
 * may already be rewritten, so never label a fallback as original. */
export function promptVersions(recorded: string | null | undefined, report?: {before?:string;after?:string;error?:string}) {
    const original=report?.before;
    return { original:original??(typeof recorded==="string"?diagnosticText(recorded):undefined),
        originalLabel:original!==undefined?"原始提示词":"记录提示词",
        parsed:report?.after, error:report?.error };
}

/** A failed status without a message does not erase the preceding concrete error. */
export function lastProblem(events: RunEvent[]) {
    return events.map(describeEvent).reverse().find(row=>row.level==="error" && row.reason);
}
export function runAlertTone(detail: Pick<RunDetail,"lifecyclePhase"|"status"|"telaObservation"|"workflowPhase">) {
    if (detail.lifecyclePhase==="archiving" || detail.lifecyclePhase==="archive_failed" || detail.lifecyclePhase==="reconciling" || detail.telaObservation || ["checking","archived"].includes(detail.workflowPhase??"")) return "warning";
    return detail.status==="failed" ? "error" : "warning";
}
