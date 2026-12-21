/** A stored-config action must not run against an unsaved or in-flight draft. */
export function workflowDraftBlockReason(dirty: boolean, busy: boolean): string | undefined {
    if (busy) return "正在更新工作流，请稍等";
    if (dirty) return "请先保存工作流配置";
    return undefined;
}

/** JSON drops undefined. Send the explicit empty sentinel when the user clears a role. */
export function standardRoleEdit(role: string | undefined): { role: string } {
    return { role: role ?? "" };
}
