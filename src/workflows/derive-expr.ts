/**
 * 字段派生公式（derive）的受限表达式求值器。
 *
 * 设计要点：
 * - 纯沙箱：自己 tokenize + 递归下降解析 + 求值，绝不用 eval / new Function，
 *   公式是存进 fields_json 的配置，服务端执行，必须防任意代码。
 * - 变量来自字段 `derive.from` 声明的标准角色（由调用方放进 vars），
 *   `size` 特殊为 { width, height }，用 `size.width` / `size.height` 访问。
 * - 白名单函数：round/floor/ceil/abs/min/max/clamp/frames17。
 * - 任何语法/名称/非法字符错误都返回 { ok:false, error }，绝不抛给上层中断生成。
 */

export type DeriveValue = number | { width: number; height: number };
export type EvalResult = { ok: true; value: number } | { ok: false; error: string };

type Token =
    | { kind: "num"; value: number }
    | { kind: "id"; value: string }
    | { kind: "punct"; value: string };

const PUNCT = "+-*/%(),.";

/** H3 latent 帧网格 17n+5（与 duration.ts 的 durationToFrames 同构，供 frames17() 用）。 */
function frames17(seconds: number, fps = 24): number {
    const frames = Math.max(5, Math.round(seconds * fps));
    return frames + (5 - frames % 17) % 17;
}

const FUNCS: Record<string, { min: number; max: number; fn: (...args: number[]) => number }> = {
    round: { min: 1, max: 1, fn: (x) => Math.round(x) },
    floor: { min: 1, max: 1, fn: (x) => Math.floor(x) },
    ceil: { min: 1, max: 1, fn: (x) => Math.ceil(x) },
    abs: { min: 1, max: 1, fn: (x) => Math.abs(x) },
    min: { min: 2, max: 16, fn: (...a) => Math.min(...a) },
    max: { min: 2, max: 16, fn: (...a) => Math.max(...a) },
    clamp: { min: 3, max: 3, fn: (x, lo, hi) => Math.min(hi, Math.max(lo, x)) },
    frames17: { min: 1, max: 2, fn: (s, fps) => frames17(s, fps ?? 24) },
};

function tokenize(src: string): Token[] | string {
    const out: Token[] = [];
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (/\s/.test(ch)) { i += 1; continue; }
        if (/[0-9]/.test(ch)) {
            let num = "";
            while (i < src.length && /[0-9]/.test(src[i])) num += src[i++];
            if (i < src.length && src[i] === ".") {
                num += src[i++];
                while (i < src.length && /[0-9]/.test(src[i])) num += src[i++];
            }
            out.push({ kind: "num", value: Number(num) });
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            let id = "";
            while (i < src.length && /[A-Za-z0-9_]/.test(src[i])) id += src[i++];
            out.push({ kind: "id", value: id });
            continue;
        }
        if (PUNCT.includes(ch)) { out.push({ kind: "punct", value: ch }); i += 1; continue; }
        return `非法字符 ${JSON.stringify(ch)}`;
    }
    return out;
}

class Parser {
    private pos = 0;
    constructor(private tokens: Token[], private vars: Record<string, DeriveValue>) {}

    private peek(): Token | undefined { return this.tokens[this.pos]; }
    private isPunct(value: string): boolean {
        const t = this.peek();
        return t?.kind === "punct" && t.value === value;
    }
    private next(): Token {
        const t = this.tokens[this.pos++];
        if (!t) throw new Error("表达式意外结束");
        return t;
    }

    parse(): number {
        if (!this.tokens.length) throw new Error("表达式为空");
        const value = this.additive();
        if (this.pos < this.tokens.length) throw new Error(`多余的符号 ${JSON.stringify(this.peek()!.value)}`);
        return value;
    }

    private additive(): number {
        let left = this.multiplicative();
        while (this.isPunct("+") || this.isPunct("-")) {
            const op = this.next().value;
            const right = this.multiplicative();
            left = op === "+" ? left + right : left - right;
        }
        return left;
    }

    private multiplicative(): number {
        let left = this.unary();
        while (this.isPunct("*") || this.isPunct("/") || this.isPunct("%")) {
            const op = this.next().value;
            const right = this.unary();
            if ((op === "/" || op === "%") && right === 0) throw new Error("除数不能为 0");
            left = op === "*" ? left * right : op === "/" ? left / right : left % right;
        }
        return left;
    }

    private unary(): number {
        if (this.isPunct("-")) { this.next(); return -this.unary(); }
        if (this.isPunct("+")) { this.next(); return this.unary(); }
        return this.primary();
    }

    private primary(): number {
        const t = this.next();
        if (t.kind === "num") return t.value;
        if (t.kind === "punct" && t.value === "(") {
            const value = this.additive();
            if (!this.isPunct(")")) throw new Error("缺少右括号 )");
            this.next();
            return value;
        }
        if (t.kind === "id") {
            // 成员访问：size.width / size.height
            if (this.isPunct(".")) {
                this.next();
                const member = this.next();
                if (member.kind !== "id") throw new Error("成员访问需要标识符");
                const obj = this.vars[t.value];
                if (!obj || typeof obj !== "object") throw new Error(`变量 ${t.value} 不是可访问成员的对象`);
                const key = member.value;
                if (key !== "width" && key !== "height") throw new Error(`不支持的成员 ${t.value}.${key}`);
                return obj[key];
            }
            // 函数调用
            if (this.isPunct("(")) {
                this.next();
                const args: number[] = [];
                if (!this.isPunct(")")) {
                    for (;;) {
                        args.push(this.additive());
                        if (this.isPunct(",")) { this.next(); continue; }
                        break;
                    }
                }
                if (!this.isPunct(")")) throw new Error("函数调用缺少右括号 )");
                this.next();
                const spec = FUNCS[t.value];
                if (!spec) throw new Error(`未知函数 ${t.value}（允许：${Object.keys(FUNCS).join("/")}）`);
                if (args.length < spec.min || args.length > spec.max) {
                    throw new Error(`${t.value} 需要 ${spec.min}${spec.max !== spec.min ? `~${spec.max}` : ""} 个参数，收到 ${args.length}`);
                }
                return spec.fn(...args);
            }
            // 普通变量
            const value = this.vars[t.value];
            if (value === undefined) throw new Error(`未知变量 ${t.value}（derive.from 未声明或未传值）`);
            if (typeof value !== "number") throw new Error(`变量 ${t.value} 是对象，需用 .width/.height 访问`);
            return value;
        }
        throw new Error(`无法解析的符号 ${JSON.stringify(t.value)}`);
    }
}

/** 求值受限表达式；成功返回有限数值，失败返回可读错误（不抛异常）。 */
export function evaluateDeriveExpr(expr: string, vars: Record<string, DeriveValue>): EvalResult {
    if (typeof expr !== "string" || !expr.trim()) return { ok: false, error: "公式为空" };
    // 上限给到 600：像「按 size 反推百万像素并吸附到节点允许的那几个档位」这种分段公式，
    // 沙箱里没有变量和条件语句，只能展开写，300 字符不够用。
    if (expr.length > 600) return { ok: false, error: "公式过长（上限 600 字符）" };
    try {
        const tokens = tokenize(expr);
        if (typeof tokens === "string") return { ok: false, error: tokens };
        const value = new Parser(tokens, vars).parse();
        if (!Number.isFinite(value)) return { ok: false, error: "结果不是有限数值" };
        return { ok: true, value };
    } catch (error) {
        return { ok: false, error: (error as Error).message };
    }
}

/**
 * 按「目标字段角色 + from 声明的标准角色」生成默认公式（LLM 只判 from，算式由这里出）。
 * 生成不了返回 null，交给用户手填 expr。
 */
export function deriveTemplate(targetRole: string, fromRoles: string[]): string | null {
    const has = (role: string) => fromRoles.includes(role);
    if (targetRole === "width" && has("size")) return "size.width";
    if (targetRole === "height" && has("size")) return "size.height";
    if (targetRole === "frames" && has("duration")) {
        return has("fps") ? "round(duration*fps)" : "round(duration*24)";
    }
    if (targetRole === "duration" && has("frames") && has("fps")) return "round(frames/fps)";
    return null;
}
