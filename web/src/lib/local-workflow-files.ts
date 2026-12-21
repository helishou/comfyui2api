import type { api } from "../api.js";

export type LocalWorkflowFile = Awaited<ReturnType<typeof api.localComfyWorkflows>>["data"][number];

export function localWorkflowKey(file: Pick<LocalWorkflowFile, "instance" | "relativePath">) {
    return JSON.stringify([file.instance, file.relativePath]);
}

const normalize = (value: string) => value.replaceAll("\\", "/").normalize("NFC").toLowerCase();

export function filterLocalWorkflowFiles(files: LocalWorkflowFile[], query: string) {
    const terms = normalize(query).trim().split(/\s+/).filter(Boolean);
    if (!terms.length) return files;
    return files.filter(file => {
        const searchable = normalize([file.instance, file.relativePath, file.name].join(" "));
        return terms.every(term => searchable.includes(term));
    });
}
