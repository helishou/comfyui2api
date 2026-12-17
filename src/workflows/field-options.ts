/** Stored configurations and imported packages are JSON, not trusted TypeScript values. */
export function readFieldOptions(value: unknown): Array<string | number> {
    if (Array.isArray(value)) {
        // Keep numeric COMBO choices as numbers and preserve empty string sentinels.
        return value.filter((item): item is string | number =>
            typeof item === "string" || (typeof item === "number" && Number.isFinite(item)));
    }
    if (typeof value === "string") {
        // The legacy field editor uses a comma-separated string for this control.
        const text = value.trim();
        return /^[{\[]/.test(text) ? [] : text.split(",").map((item) => item.trim()).filter(Boolean);
    }
    return [];
}
