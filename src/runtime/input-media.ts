/** Task-owned counts. Each supplied item occupies one role; anchors aren't ordinary pictures. */
export type InputMedia = { images: number; videos: number; audios: number; firstFrame: number; lastFrame: number };
export type MediaRole = keyof InputMedia;
export const emptyMedia = (images = 0): InputMedia => ({images,videos:0,audios:0,firstFrame:0,lastFrame:0});
export function readInputMedia(value: unknown): InputMedia | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const row = value as Record<string,unknown>, result = emptyMedia();
    for (const role of Object.keys(result) as MediaRole[]) {
        const n = row[role];
        if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || ((role === "firstFrame" || role === "lastFrame") && n > 1)) return;
        result[role] = n;
    }
    return result;
}
export const sceneCount = (m: InputMedia) => m.images + m.videos + m.audios + m.firstFrame + m.lastFrame;
