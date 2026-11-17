import dayjs from "dayjs";

/** 后端时间戳统一存 UTC ISO（保留 Z）；日志界面按浏览器本机时区展示。 */
export function formatLocalTime(value?: string | null): string {
    if (!value) return "—";
    const time = dayjs(value);
    return time.isValid() ? time.format("YYYY-MM-DD HH:mm:ss") : "—";
}
