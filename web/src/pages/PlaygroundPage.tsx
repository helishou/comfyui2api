import { isTelaSize } from "../../../src/runtime/tela-options";
import { readFieldOptions } from "../../../src/workflows/field-options";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
    Alert, App as AntApp, AutoComplete, Button, Card, Collapse, Divider, Empty, Input, InputNumber, Select, Space, Spin, Switch, Tabs, Tag, Tooltip, Typography,
} from "antd";
import { api, getToken, type ExposedModel, type ExposedModelDetail, type ModelFieldSpec, type StyleRecipe } from "../api";
import { AttemptCard, type Attempt, type Cap } from "../components/AttemptCard";
import { libraryReturnPath } from "../lib/workflow-library-location";
import { createPlaygroundLifecycle, waitForPoll } from "../lib/playground-lifecycle";
import {
    TELA_CFG_OPTIONS, TELA_FRAMES_OPTIONS, TELA_PRIMARY_FIELDS, telaSamplerChoices, TELA_SECONDS_OPTIONS,
    TELA_SIZE_LABELS, TELA_STEPS_OPTIONS, telaAdvancedParams, telaQualityFromSteps, telaQualityOptions,
    telaQualityTargets, telaQualityToSteps, telaSizeChoices, withFallback,
} from "../lib/tela-standard-params";
import { playgroundBody, playgroundRequest, playgroundTelaFamily } from "../lib/playground-request";
import { runDetailPath } from "../lib/task-views";
import { JsonBlock } from "../lib/prompt-display";
type ParamValue = string | number | boolean | undefined;
type RefKind = "images" | "audios" | "videos";

type RefFile = { uid: string; kind: RefKind; file: File; url: string; name: string; isImage: boolean };


const CAP_LABEL: Record<Cap, string> = { text: "文字", image: "图片", video: "视频", audio: "音频" };
const CAP_COLOR: Record<Cap, string> = { text: "green", image: "blue", video: "purple", audio: "cyan" };
const EXAMPLE: Record<Cap, string> = {
    text: "用一句话介绍你自己",
    image: "一只橘猫躺在木质窗台上晒太阳，午后柔光，浅景深",
    video: "镜头缓慢推近，海面泛着夕阳的金光，帆船从右侧划过",
    audio: "你好，这是一段试用语音",
};
const MAX_REFS = 5;
/** 记住每个能力上次选的模型：换页/刷新回来不用重选；模型下架后由 refresh 自动纠正 */
const MODEL_MEMORY_KEY = "comfyui2api.playground.model";

/** 对话类（chat/completions）专用参数 */
const CHAT_PARAMS: Array<{ key: string; label: string; type: "number" | "text" | "select"; options?: string[]; placeholder?: string }> = [
    { key: "temperature", label: "temperature", type: "number", placeholder: "0–2" },
    { key: "top_p", label: "top_p", type: "number", placeholder: "0–1" },
    { key: "max_tokens", label: "max_tokens", type: "number", placeholder: "最大输出 token" },
    { key: "seed", label: "seed", type: "number", placeholder: "上游支持才有用" },
    { key: "presence_penalty", label: "presence_penalty", type: "number", placeholder: "-2–2" },
    { key: "frequency_penalty", label: "frequency_penalty", type: "number", placeholder: "-2–2" },
    { key: "stop", label: "stop", type: "text", placeholder: "多个用 | 分隔" },
    { key: "response_format", label: "response_format", type: "select", options: ["", "text", "json_object"] },
    { key: "reasoning_effort", label: "reasoning_effort", type: "select", options: ["", "off", "minimal", "low", "medium", "high"] },
];

const MEDIA_PARAM_LABEL: Record<string, { label: string; type: "number" | "text" | "size" }> = {
    prompt: { label: "提示词", type: "text" },
    negative_prompt: { label: "负面提示词", type: "text" },
    size: { label: "尺寸 size", type: "size" },
    seed: { label: "种子 seed", type: "number" },
    steps: { label: "步数 steps", type: "number" },
    cfg: { label: "CFG", type: "number" },
    guidance: { label: "guidance", type: "number" },
    fps: { label: "帧率 fps", type: "number" },
    frames: { label: "帧数 frames", type: "number" },
    seconds: { label: "时长 seconds", type: "number" },
    voice: { label: "音色 voice", type: "text" },
    speed: { label: "语速 speed", type: "number" },
    language: { label: "语言 language", type: "text" },
    quality: { label: "quality", type: "text" },
    style: { label: "style", type: "text" },
    audio: { label: "音频模式", type: "text" },
    sampler: { label: "采样器", type: "text" },
    knots: { label: "Sigma 序列", type: "text" },
    ref_image_size: { label: "参考图尺寸模式", type: "text" },
};

/** Tela 面板用纯中文短标签（去掉 openai 字段名后缀，降低选择压力）；技术映射保留在 meta 提示里。 */
const TELA_FIELD_LABELS: Record<string, string> = {
    size: "尺寸",
    seconds: "时长",
    frames: "帧数",
    fps: "帧率",
    steps: "采样步数",
    cfg: "引导强度 CFG",
    sampler: "采样器",
    seed: "随机种子",
    audio: "音频模式",
    ref_image_size: "参考图尺寸",
    negative_prompt: "负面提示词",
};

const SIZE_OPTIONS = ["", "1024x1024", "1536x1024", "1024x1536", "1792x1024", "1024x1792", "1280x720", "720x1280", "1920x1080", "1080x1920"];
const MEDIA_PARAMS = new Set(["image", "images", "video", "videos", "audio", "audios", "mask"]);
// 图片模型不存在时长/音色这些维度，哪怕 roles 全表里有也不该摊出来
const IMAGE_IRRELEVANT_PARAMS = new Set(["seconds", "voice", "speed", "frames", "fps"]);

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const token = getToken();
    return { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra };
}


const isMediaField = (spec: ModelFieldSpec) => spec.type === "image" || spec.type === "video" || spec.type === "audio";

const kindOfFile = (file: File): RefKind =>
    file.type.startsWith("image/") ? "images" : file.type.startsWith("video/") ? "videos" : "audios";

/**
 * 试用页：客户端那条链路的快速验证台。
 *
 * 结构与画布首页的 composer 对齐：能力 tabs → 模型 → 参考素材 chips → 大输入框 → 参数（折叠）→ 提交，
 * 结果按尝试铺成卡片流。参考图既能上传（图片/视频/音频走 multipart），也能在文字模型上作为 vision 输入。
 */
export function PlaygroundPage() {
    const { message } = AntApp.useApp();
    const [searchParams] = useSearchParams();
    const linkedModelId = searchParams.get("model");
    const [models, setModels] = useState<ExposedModel[]>([]);
    const [loading, setLoading] = useState(false);
    const [cap, setCap] = useState<Cap>("text");
    const [selected, setSelected] = useState<Record<Cap, string | undefined>>(() => {
        try {
            const raw = localStorage.getItem(MODEL_MEMORY_KEY);
            const saved = raw ? (JSON.parse(raw) as Partial<Record<Cap, string | undefined>>) : {};
            return { text: saved.text, image: saved.image, video: saved.video, audio: saved.audio };
        } catch {
            return { text: undefined, image: undefined, video: undefined, audio: undefined };
        }
    });
    const [detail, setDetail] = useState<ExposedModelDetail | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [prompt, setPrompt] = useState("");
    const [systemPrompt, setSystemPrompt] = useState("");
    const [pins, setPins] = useState<Partial<Record<"first_frame" | "last_frame", File>>>({});
    const [refs, setRefs] = useState<RefFile[]>([]);
    const [std, setStd] = useState<Record<string, ParamValue>>({});
    const [fieldValues, setFieldValues] = useState<Record<string, ParamValue>>({});
    // 动态 LoRA（实验性）：每次请求现场传 [{name,strength}]，由执行器补进工作流图
    const [loraRows, setLoraRows] = useState<Array<{ name: string; strength: number | undefined }>>([]);
    // 风格配方：按当前底模 id 隔离，应用时把 loraSlots 回填到上面的动态 LoRA 区
    const [recipes, setRecipes] = useState<StyleRecipe[]>([]);
    const [recipeName, setRecipeName] = useState("");
    const [selectedRecipe, setSelectedRecipe] = useState<string | undefined>(undefined);
    const [advanced, setAdvanced] = useState("");
    const [showAllFields, setShowAllFields] = useState(false);
    const [dryRun, setDryRun] = useState(false);
    const [telaPreview, setTelaPreview] = useState(false);
    const [stream, setStream] = useState(true);
    const [running, setRunning] = useState(false);
    const [attempts, setAttempts] = useState<Attempt[]>([]);
    const [dragging, setDragging] = useState(false);
    // 默认折叠：参数多到十几项，展开会盖住输入框（画布首页也是收在 popover 里）
    const [paramsOpen, setParamsOpen] = useState<string[]>([]);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const dropRef = useRef<HTMLDivElement | null>(null);
    const [lifecycle] = useState(createPlaygroundLifecycle);
    useEffect(() => () => lifecycle.stop(), [lifecycle]);

    const refresh = useCallback(() => {
        setLoading(true);
        api.exposedModels()
            .then((value) => {
                setModels(value.data);
                const linked = value.data.find(item => item.id === linkedModelId && item.capability === "video");
                if (linked) setCap("video");
                setSelected((prev) => {
                    const next = { ...prev };
                    for (const key of ["text", "image", "video", "audio"] as Cap[]) {
                        const first = value.data.find((item) => (item.capability ?? "workflow") === key);
                        if (!next[key] || !value.data.some((item) => item.id === next[key])) next[key] = first?.id;
                    }
                    if (linked) next.video = linked.id;
                    return next;
                });
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    }, [message, linkedModelId]);

    useEffect(() => { refresh(); }, [refresh]);

    useEffect(() => {
        try {
            localStorage.setItem(MODEL_MEMORY_KEY, JSON.stringify(selected));
        } catch {
            // 隐私模式/配额满时只是记不住，不影响试用
        }
    }, [selected]);

    const byCap = useMemo(() => {
        const map: Record<Cap, ExposedModel[]> = { text: [], image: [], video: [], audio: [] };
        for (const model of models) {
            const key = (model.capability ?? "workflow") as Cap;
            if (map[key]) map[key].push(model);
        }
        return map;
    }, [models]);

    const caps = (["text", "image", "video", "audio"] as Cap[]).filter((key) => byCap[key].length > 0);
    const activeModel = selected[cap];
    const selectedModel = models.find(model => model.id === activeModel);
    const telaFamily = cap === "video" ? playgroundTelaFamily(selectedModel, refs.length + Object.values(pins).filter(Boolean).length, detail?.family) : undefined;
    const tela = telaFamily !== undefined;

    useEffect(() => {
        if (caps.length && !caps.includes(cap)) setCap(caps[0] as Cap);
    }, [caps, cap]);

    // 切模型/能力：拉模型规格；参考素材与参数清空（媒体槽位数会变，留着会串味）
    useEffect(() => {
        setStd({});
        setFieldValues({});
        setLoraRows([]);
        setRefs([]);
        setPins({});
        setDetail(null);
        if (!activeModel || cap === "text") return;
        setDetailLoading(true);
        api.exposedModelDetail(activeModel)
            .then((value) => setDetail(value))
            .catch((error: Error) => message.error(`读模型规格失败：${error.message}`))
            .finally(() => setDetailLoading(false));
    }, [activeModel, cap, message]);

    // 风格配方按当前底模 id 拉取（跟 /v1/models 里的 id 同口径）
    const loadRecipes = useCallback(() => {
        if (!activeModel || cap === "text" || tela) { setRecipes([]); return; }
        api.styleRecipes(activeModel)
            .then((value) => setRecipes(value.data))
            .catch((error: Error) => message.error(`读风格配方失败：${error.message}`));
    }, [activeModel, cap, message, tela]);
    useEffect(() => { loadRecipes(); setSelectedRecipe(undefined); }, [loadRecipes]);

    // 应用 = 把配方的 loraSlots 回填到动态 LoRA 区；生成请求仍走既有 loras 通道
    const applyRecipe = (id: string) => {
        const recipe = recipes.find((item) => item.id === id);
        if (!recipe) return;
        setLoraRows(recipe.loraSlots.map((slot) => ({ name: slot.name, strength: slot.strength })));
        setSelectedRecipe(id);
        setRecipeName(recipe.label);
        message.success(`已应用配方「${recipe.label}」，可继续增删 LoRA 再生成`);
    };
    const saveRecipe = () => {
        if (!activeModel) return;
        const slots = loraRows
            .map((row) => ({ name: row.name.trim(), strength: Number(row.strength ?? 0.8) }))
            .filter((row) => row.name);
        if (!slots.length) { message.warning("先添加至少一个 LoRA"); return; }
        const label = recipeName.trim() || `配方 ${new Date().toLocaleString()}`;
        api.saveStyleRecipe({ ...(selectedRecipe ? { id: selectedRecipe } : {}), label, baseModelId: activeModel, loraSlots: slots })
            .then((saved) => {
                setSelectedRecipe(saved.id);
                setRecipeName(saved.label);
                loadRecipes();
                message.success(`已保存配方「${saved.label}」`);
            })
            .catch((error: Error) => message.error(`保存配方失败：${error.message}`));
    };
    const removeRecipe = (id: string) => {
        api.deleteStyleRecipe(id)
            .then(() => {
                if (selectedRecipe === id) setSelectedRecipe(undefined);
                loadRecipes();
                message.success("配方已删除");
            })
            .catch((error: Error) => message.error(`删除配方失败：${error.message}`));
    };

    const roles = detail?.standard_params?.roles ?? [];
    const paramBinding = useMemo(() => {
        const map = new Map<string, { bound: boolean; field?: string | null }>();
        for (const role of roles) {
            const param = role.openai_param;
            if (!param) continue;
            const prev = map.get(param);
            const bound = Boolean(role.bound);
            if (!prev || (!prev.bound && bound)) map.set(param, { bound, field: role.field });
        }
        return map;
    }, [roles]);

    const coveredFields = useMemo(() => {
        const set = new Set<string>();
        for (const role of roles) if (role.bound && role.field) set.add(role.field);
        return set;
    }, [roles]);

    const customFields = useMemo(() => {
        const all = (detail?.parameter_spec ?? []).filter((spec) => !spec.is_prompt && !isMediaField(spec));
        return showAllFields ? all : all.filter((spec) => !coveredFields.has(spec.id));
    }, [detail, coveredFields, showAllFields]);

    const requiredMissing = customFields.filter((spec) => spec.required && fieldValues[spec.id] === undefined).length;

    const standardParams = useMemo(() => {
        if (!detail) return [];
        const usable = roles.filter((role) => {
            if (!role.openai_param || role.role === "prompt") return false;
            const param = String(role.openai_param);
            if (MEDIA_PARAMS.has(param) && !(tela && param === "audio")) return false;
            if (cap === "image" && IMAGE_IRRELEVANT_PARAMS.has(param)) return false;
            return showAllFields || Boolean(role.bound);
        });
        return Array.from(new Set(usable.map((role) => String(role.openai_param))));
    }, [detail, roles, cap, showAllFields, tela]);

    /** 全表里跟能力相关、但没绑到字段上的参数个数 —— 用来解释「为什么少了几个」 */
    const unboundParamCount = useMemo(() => {
        if (!detail) return 0;
        const relevant = roles.filter((role) => {
            if (!role.openai_param || role.role === "prompt" || role.bound) return false;
            const param = String(role.openai_param);
            if (MEDIA_PARAMS.has(param)) return false;
            return !(cap === "image" && IMAGE_IRRELEVANT_PARAMS.has(param));
        });
        return new Set(relevant.map((role) => String(role.openai_param))).size;
    }, [detail, roles, cap]);

    const slotHint = useMemo(() => {
        if (cap === "text") return "文字模型会把参考图作为 vision 输入（不支持视觉的上游会报错）";
        const slots = detail?.media_inputs ?? { images: [], videos: [], audios: [] };
        const counts = (detail?.image_input?.counts ?? []) as number[];
        const total = (slots.images?.length ?? 0) + (slots.videos?.length ?? 0) + (slots.audios?.length ?? 0);
        if (!total) {
            return refs.length
                ? "已带素材：引擎会按图生图 / 图生视频路由（模型需要有 single/multi 路由，否则会报错）"
                : "未声明媒体槽；带素材时按图生图路由";
        }
        return `媒体槽：图 ${slots.images?.length ?? 0} / 视频 ${slots.videos?.length ?? 0} / 音频 ${slots.audios?.length ?? 0}${counts.length ? `（可接受张数 ${counts.join("/")}）` : ""}`;
    }, [cap, detail, refs.length]);

    const pushAttempt = (attempt: Attempt) => setAttempts((list) => [attempt, ...list].slice(0, 30));
    const patchAttempt = (key: string, patch: Partial<Attempt>) =>
        setAttempts((list) => list.map((item) => (item.key === key ? { ...item, ...patch } : item)));

    /* -------------------------------------------------------------- 参考素材 */

    const addFiles = useCallback((files: File[]) => {
        if (!files.length) return;
        setRefs((current) => {
            const room = MAX_REFS - current.length;
            if (room <= 0) { message.warning(`最多 ${MAX_REFS} 个参考素材`); return current; }
            const next = files.slice(0, room).map((file) => ({
                uid: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                kind: kindOfFile(file),
                file,
                url: URL.createObjectURL(file),
                name: file.name,
                isImage: file.type.startsWith("image/"),
            }));
            if (files.length > room) message.warning(`只加了前 ${room} 个（上限 ${MAX_REFS}）`);
            return [...current, ...next];
        });
    }, [message]);

    // 拖拽 + 粘贴：画布首页也是这么收素材的
    useEffect(() => {
        const node = dropRef.current;
        if (!node) return;
        const onDragOver = (event: DragEvent) => { event.preventDefault(); setDragging(true); };
        const onDragLeave = () => setDragging(false);
        const onDrop = (event: DragEvent) => {
            event.preventDefault();
            setDragging(false);
            const files = Array.from(event.dataTransfer?.files ?? []);
            addFiles(files);
        };
        node.addEventListener("dragover", onDragOver);
        node.addEventListener("dragleave", onDragLeave);
        node.addEventListener("drop", onDrop);
        return () => {
            node.removeEventListener("dragover", onDragOver);
            node.removeEventListener("dragleave", onDragLeave);
            node.removeEventListener("drop", onDrop);
        };
    }, [addFiles]);

    const onPaste = (event: React.ClipboardEvent) => {
        const files = Array.from(event.clipboardData?.files ?? []);
        if (!files.length) return;
        event.preventDefault();
        addFiles(files);
    };

    const removeRef = (uid: string) => setRefs((list) => list.filter((item) => item.uid !== uid));

    /* -------------------------------------------------------------- 请求体 */

    const cleanStd = (): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(std)) {
            if (value === undefined || value === "" || value === null) continue;
            if (key === "stop" && typeof value === "string") {
                const list = value.split("|").map((item) => item.trim()).filter(Boolean);
                if (list.length) out.stop = list;
                continue;
            }
            out[key] = value;
        }
        return out;
    };

    const cleanFields = (): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(fieldValues)) {
            if (value === undefined || value === "" || value === null) continue;
            out[key] = value;
        }
        return out;
    };

    const fileToDataUrl = (file: File) => new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(new Error("读文件失败"));
        reader.readAsDataURL(file);
    });

    const buildBody = async (model: string, forceValidation: boolean): Promise<Record<string, unknown>> => {
        const base: Record<string, unknown> = { model };
        const standard = cleanStd();
        if (cap === "text") {
            const messages: Array<{ role: string; content: unknown }> = [];
            if (systemPrompt.trim()) messages.push({ role: "system", content: systemPrompt.trim() });
            const images = refs.filter((ref) => ref.isImage);
            if (images.length) {
                // vision：OpenAI 的 multimodal content 数组，引擎原样转发
                const parts: unknown[] = [{ type: "text", text: prompt }];
                for (const ref of images) parts.push({ type: "image_url", image_url: { url: await fileToDataUrl(ref.file) } });
                messages.push({ role: "user", content: parts });
            } else {
                messages.push({ role: "user", content: prompt });
            }
            Object.assign(base, { messages, stream }, standard);
        } else if (cap === "audio") {
            Object.assign(base, { input: prompt }, standard);
        } else {
            Object.assign(base, { prompt }, standard);
        }
        const fields = cleanFields();
        if (Object.keys(fields).length) base.params = fields;
        // 动态 LoRA（实验性）：图片/视频走独立 loras 通道，执行器现场补图
        if ((cap === "image" || cap === "video") && !tela) {
            const loras = loraRows
                .map((row) => ({ name: row.name.trim(), strength: Number(row.strength ?? 0.8) }))
                .filter((row) => row.name);
            if (loras.length) base.loras = loras;
        }
        const body = playgroundBody(base, advanced, { cap, validateOnly: dryRun, forceValidation, telaPreview: tela && telaPreview });
        if (tela && body.size !== undefined && !isTelaSize(body.size)) {
            throw new Error("Tela 尺寸必须为宽x高，且宽高均为 32 的倍数");
        }
        return body;
    };

    const buildInit = (body: Record<string, unknown>): RequestInit => {
        const frameFiles = tela ? Object.entries(pins).filter((entry): entry is [string, File] => Boolean(entry[1])) : [];
        const files = refs.filter(ref => !(cap === "text" && ref.isImage)).map(ref => [ref.kind, ref.file] as const);
        return playgroundRequest(body, [...frameFiles, ...files], prompt, authHeaders());
    };

    /* -------------------------------------------------------------- 发送 */

    const runText = async (key: string, init: RequestInit, started: number) => {
        const response = await fetch("/v1/chat/completions", init);
        if (!response.ok) {
            const body = await response.text();
            let readable = body.slice(0, 400);
            try {
                const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
                const detail = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message;
                if (detail) readable = String(detail).slice(0, 400);
            } catch { /* 非 JSON 响应保留原文 */ }
            patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: readable, raw: body.slice(0, 4000) });
            return;
        }
        if (!stream) {
            const body = await response.text();
            let text = "";
            try {
                text = String((JSON.parse(body) as { choices?: Array<{ message?: { content?: string } }> }).choices?.[0]?.message?.content ?? "");
            } catch { text = body; }
            patchAttempt(key, {
                ok: true, status: response.status, ms: Date.now() - started, text, raw: body.slice(0, 8000),
                channel: decodeURIComponent(response.headers.get("x-channel") ?? "") || undefined,
                taskId: response.headers.get("x-task-id") ?? undefined,
            });
            return;
        }
        const reader = response.body?.getReader();
        if (!reader) { patchAttempt(key, { ok: false, status: 502, ms: Date.now() - started, error: "响应没有 body" }); return; }
        const decoder = new TextDecoder();
        let buffer = "";
        let text = "";
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("data:")) continue;
                const payload = trimmed.slice(5).trim();
                if (!payload || payload === "[DONE]") continue;
                try {
                    const chunk = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
                    const piece = chunk.choices?.[0]?.delta?.content;
                    if (piece) {
                        text += piece;
                        patchAttempt(key, { text, streaming: true, ms: Date.now() - started });
                    }
                } catch { /* keep-alive / 非 JSON 行 */ }
            }
        }
        patchAttempt(key, {
            ok: true, status: response.status, streaming: false, text, ms: Date.now() - started,
            channel: decodeURIComponent(response.headers.get("x-channel") ?? "") || undefined,
            taskId: response.headers.get("x-task-id") ?? undefined,
        });
    };

    const runImage = async (key: string, init: RequestInit, started: number) => {
        const response = await fetch("/v1/images/generations", init);
        const body = await response.text();
        if (!response.ok) {
            patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: body.slice(0, 400), raw: body.slice(0, 4000) });
            return;
        }
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { /* 非 JSON */ }
        if (parsed.object === "params_preview") {
            patchAttempt(key, { ok: true, status: response.status, ms: Date.now() - started, text: "参数预演（dry_run）：没有真正出图", raw: JSON.stringify(parsed, null, 2) });
            return;
        }
        const urls = ((parsed.data as Array<{ url?: string; b64_json?: string }> | undefined) ?? [])
            .map((item) => item.url ?? (item.b64_json ? `data:image/png;base64,${item.b64_json}` : ""))
            .filter(Boolean);
        patchAttempt(key, { ok: true, status: response.status, ms: Date.now() - started, mediaUrls: urls, raw: body.slice(0, 8000) });
    };

    const runVideo = async (key: string, init: RequestInit, started: number) => {
        const response = await fetch("/v1/videos", init);
        const body = await response.text();
        if (!response.ok) {
            patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: body.slice(0, 400), raw: body.slice(0, 4000) });
            return;
        }
        const parsed = JSON.parse(body) as Record<string, unknown> & { id?: string };
        if (parsed.object === "params_preview") {
            patchAttempt(key, { ok: true, status: response.status, ms: Date.now() - started, text: "参数预演（dry_run）：没有提交任务", raw: JSON.stringify(parsed, null, 2) });
            return;
        }
        const taskId = parsed.id ?? "";
        if (!taskId) throw new Error("未收到任务 ID，请在任务中心核对后再提交");
        patchAttempt(key, { ok: true, status: response.status, taskId, ...(tela && taskId ? { taskLink: runDetailPath("task:" + taskId) } : {}), raw: body.slice(0, 4000), text: "任务已提交，等待出片…" });
        for (let round = 0; round < 300; round += 1) {
            await waitForPoll(2000, init.signal!);
            const detailResponse = await fetch(`/v1/videos/${encodeURIComponent(taskId)}`, { headers: authHeaders(), signal: init.signal });
            if (!detailResponse.ok) throw new Error(`查询任务失败（HTTP ${detailResponse.status}），任务可能仍在运行，请到任务中心核对`);
            const video = await detailResponse.json() as { status?: string; progress?: number; urls?: string[]; poster_url?: string;
                preview?: { source?: string }; preview_url?: string; error?: { message?: string } };
            const active = video.status === "queued" || video.status === "in_progress";
            patchAttempt(key, { text: `任务 ${video.status} ${Math.round((video.progress ?? 0) * 100)}%`,
                // The gateway advertises preview eligibility only for the actual
                // submitted request. Never follow a caller/provider-supplied URL.
                telaPreviewTaskId: active && video.preview?.source === "tela" && video.preview_url ? taskId : undefined });
            if (video.status === "completed") {
                patchAttempt(key, { mediaUrls: video.urls ?? [], posterUrl: video.poster_url, text: undefined, ms: Date.now() - started });
                return;
            }
            if (video.status === "failed") {
                patchAttempt(key, { ok: false, error: video.error?.message ?? "生成失败", ms: Date.now() - started });
                return;
            }
        }
        patchAttempt(key, { text: "已停止等待（10 分钟），任务可能仍在运行，请到任务中心查看", telaPreviewTaskId: undefined, ms: Date.now() - started });
    };

    const runAudio = async (key: string, init: RequestInit, started: number) => {
        const response = await fetch("/v1/audio/speech", init);
        const type = response.headers.get("content-type") ?? "";
        if (!response.ok || type.includes("application/json")) {
            const body = await response.text();
            try {
                const parsed = JSON.parse(body) as { object?: string; error?: { message?: string } };
                if (parsed.object === "params_preview") {
                    patchAttempt(key, { ok: true, status: response.status, ms: Date.now() - started, text: "参数预演（dry_run）", raw: JSON.stringify(parsed, null, 2) });
                    return;
                }
                patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: parsed.error?.message ?? body.slice(0, 400), raw: body.slice(0, 4000) });
            } catch {
                patchAttempt(key, { ok: false, status: response.status, ms: Date.now() - started, error: body.slice(0, 400) });
            }
            return;
        }
        const blob = await response.blob();
        patchAttempt(key, {
            ok: true, status: response.status, ms: Date.now() - started,
            mediaUrls: [URL.createObjectURL(blob)],
            raw: `${type} · ${(blob.size / 1024).toFixed(1)} KB`,
        });
    };

    const submit = async (forceValidation = false) => {
        if (!activeModel) { message.warning("先选一个模型"); return; }
        if (!prompt.trim()) { message.warning("写点内容再发"); return; }
        const owner = lifecycle.begin();
        if (!owner) return;
        setRunning(true);
        let body: Record<string, unknown>;
        let init: RequestInit;
        try {
            body = await buildBody(activeModel, forceValidation);
            owner.signal.throwIfAborted();
            init = { ...buildInit(body), signal: owner.signal };
        } catch (error) {
            if (!owner.signal.aborted) message.error((error as Error).message);
            if (lifecycle.finish(owner)) setRunning(false);
            return;
        }
        const key = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const started = Date.now();
        pushAttempt({
            key,
            at: new Date().toISOString(),
            cap,
            model: activeModel,
            prompt: prompt.trim(),
            ms: 0,
            status: 0,
            ok: true,
            streaming: cap === "text" && stream,
            refCount: refs.length,
            request: JSON.stringify(body, (field, value) => (typeof value === "string" && value.startsWith("data:") ? `${value.slice(0, 40)}…(${value.length}B)` : value), 2).slice(0, 4000),
        });
        const runner = cap === "text" ? runText : cap === "image" ? runImage : cap === "video" ? runVideo : runAudio;
        runner(key, init, started)
            .catch((error: Error) => owner.signal.aborted
                ? patchAttempt(key, { streaming: false, telaPreviewTaskId: undefined, text: "已停止等待，服务端任务可能仍在执行，请到任务中心核对", ms: Date.now() - started })
                : patchAttempt(key, { ok: false, streaming: false, telaPreviewTaskId: undefined, error: error.message }))
            .finally(() => { if (lifecycle.finish(owner)) setRunning(false); });
    };

    /* -------------------------------------------------------------- 参数控件 */

    const renderFieldInput = (spec: ModelFieldSpec) => {
        const value = fieldValues[spec.id];
        const setValue = (next: ParamValue) => setFieldValues((prev) => ({ ...prev, [spec.id]: next }));
        if (spec.type === "boolean") {
            return (
                <Select
                    size="small"
                    allowClear
                    style={{ width: "100%" }}
                    value={value === undefined ? undefined : value ? "true" : "false"}
                    onChange={(next) => setValue(next === undefined ? undefined : next === "true")}
                    placeholder={spec.default === true ? "默认 开" : spec.default === false ? "默认 关" : "不传"}
                    options={[{ value: "true", label: "开" }, { value: "false", label: "关" }]}
                />
            );
        }
        const choices = readFieldOptions(spec.options);
        if (choices.length) {
            return (
                <Select
                    size="small"
                    allowClear
                    style={{ width: "100%" }}
                    value={value as string | undefined}
                    onChange={(next) => setValue(next)}
                    placeholder={spec.default !== undefined ? String(spec.default) : "默认"}
                    options={choices.map((option) => ({ value: option, label: String(option) }))}
                />
            );
        }
        if (spec.type === "number" || spec.type === "int" || spec.type === "float") {
            return (
                <InputNumber
                    size="small"
                    style={{ width: "100%" }}
                    value={value as number | undefined}
                    onChange={(next) => setValue(next ?? undefined)}
                    min={spec.min}
                    max={spec.max}
                    step={spec.step ?? 1}
                    placeholder={spec.default !== undefined ? String(spec.default) : "默认"}
                />
            );
        }
        return (
            <Input
                size="small"
                value={value as string | undefined}
                onChange={(event) => setValue(event.target.value)}
                placeholder={spec.default !== undefined ? String(spec.default) : "默认"}
            />
        );
    };

    const renderStandardInput = (param: string) => {
        const meta = MEDIA_PARAM_LABEL[param] ?? { label: param, type: "text" as const };
        const binding = paramBinding.get(param);
        const disabled = Boolean(detail) && binding ? !binding.bound : false;
        const value = std[param];
        // 互斥参数：设了其一就清掉另一项，切换时不会同时提交被后端拒收
        const setValue = (next: ParamValue) => setStd((prev) => {
            const merged: Record<string, ParamValue> = { ...prev, [param]: next };
            if (tela && param === "seconds") delete merged.frames;
            if (tela && param === "frames") delete merged.seconds;
            if (next === undefined) delete merged[param];
            return merged;
        });
        const fallback = detail?.defaults?.[param];
        const placeholder = fallback === undefined ? "默认" : String(fallback);
        // 试用页收敛成下拉：常用值直接选，预设默认值不在列表时补进选项
        const select = (options: Array<{ value: unknown; label: string }>, hint: string) => (
            <Select size="small" style={{ width: "100%" }} value={value as never} allowClear
                placeholder={hint} options={options}
                onChange={(next) => setValue(next === undefined || next === null ? undefined : next as ParamValue)} />
        );
        const textOption = (values: readonly string[], extra?: string) => values.map((item) => ({ value: item, label: item })).concat(extra ? [{ value: extra, label: extra }] : []);
        const sizeOptions = telaSizeChoices(fallback, value)
            .map((item) => ({ value: item, label: TELA_SIZE_LABELS[item] ?? (item === fallback ? `${item}（预设默认）` : item) }));
        const numericOption = (values: readonly number[], suffix: string) =>
            withFallback(values, fallback as number | undefined).map((item) => ({ value: item, label: `${item} ${suffix}`.trim() }));
        const control = tela && param === "size"
            ? <AutoComplete size="small" style={{ width: "100%" }} value={value as string | undefined} allowClear
                aria-label="Tela 尺寸（宽高均为 32 的倍数）"
                status={value && !isTelaSize(value) ? "error" : undefined}
                options={sizeOptions}
                placeholder={fallback === undefined ? "选择或输入，如 1280x704" : `默认 ${fallback}，可改`}
                onChange={(next: string) => setValue(next || undefined)} />
            : tela && param === "seconds"
                ? select(numericOption(TELA_SECONDS_OPTIONS, "秒"), fallback === undefined ? "跟随模型默认（与帧数二选一）" : `默认 ${fallback} 秒`)
                : tela && param === "frames"
                    ? select(numericOption(TELA_FRAMES_OPTIONS, "帧"), fallback === undefined ? "跟随模型默认（与时长二选一）" : `默认 ${fallback} 帧`)
                    : tela && param === "steps"
                        ? select(numericOption(TELA_STEPS_OPTIONS, "步"), fallback === undefined ? "跟随模型默认" : `默认 ${fallback} 步`)
                        : tela && param === "cfg"
                            ? select(numericOption(TELA_CFG_OPTIONS, ""), fallback === undefined ? "跟随模型默认" : `默认 ${fallback}`)
                            : tela && param === "sampler"
                                ? select(textOption(telaSamplerChoices(telaFamily)),
                                    fallback === undefined ? "跟随模型默认" : `默认 ${fallback}`)
                                : tela && param === "seed"
                                    ? <InputNumber size="small" style={{ width: "100%" }} value={value as number | undefined}
                                        min={-1} max={0xffffffff} step={1} placeholder="随机（留空或 -1）"
                                        onChange={(next) => setValue(next ?? undefined)} />
                                    : tela && param === "ref_image_size"
                                        ? select([{ value: "match", label: "match · 匹配生成像素面积" }, { value: "max", label: "max · 保留细节" }], placeholder)
                                        : tela && param === "audio"
                                            ? select([{ value: "generate", label: "生成音频" }, { value: "forced", label: "使用输入音频" }, { value: "none", label: "无音频" }], placeholder)
                                            : meta.type === "size"
                                            ? (
                <Select
                    size="small"
                    style={{ width: "100%" }}
                    value={value as string | undefined}
                    onChange={(next) => setValue(next)}
                    placeholder="跟随模型默认"
                    options={SIZE_OPTIONS.map((option) => ({ value: option, label: option || "（默认）" }))}
                />
            )
            : meta.type === "number"
                ? <InputNumber size="small" style={{ width: "100%" }} value={value as number | undefined} onChange={(next) => setValue(next ?? undefined)} placeholder={placeholder} />
                : <Input size="small" value={value as string | undefined} onChange={(event) => setValue(event.target.value)} placeholder={placeholder} />;
        return (
            <div key={param} className="param-field">
                <div className="param-field__label">
                    <span>{tela ? (TELA_FIELD_LABELS[param] ?? meta.label) : meta.label}</span>
                    <span className="param-field__meta">{disabled ? "模型未绑定" : binding?.field ? `→ ${binding.field}` : ""}</span>
                </div>
                <Tooltip title={disabled ? "该模型没有绑定这个字段，设了也会被忽略" : ""}>
                    <div style={{ opacity: disabled ? 0.55 : 1 }}>{control}</div>
                </Tooltip>
            </div>
        );
    };

    // 质量是 Tela 主区的虚拟参数：H3 没有独立 quality 字段，这里映射到真实采样步数。
    // 标准档删除 steps，使请求回退到模型预设自带的 Sigma 序列；流畅/精细显式给 steps，
    // 后端合并预设时会移除 knots（withTelaPresetDefaults），不会互斥报错。
    // 质量档步数按当前模型自身默认步数派生（Magi2 默认 8 步、H3 走 knots 时回退经验档），
    // 候选合并预设默认值；标准档不提交 steps，保留模型预设的 Sigma 序列。
    const qualityStepsFallback = detail?.defaults?.steps;
    const qualityStepsCandidates = withFallback(TELA_STEPS_OPTIONS, qualityStepsFallback as number | undefined);
    const qualityTargets = telaQualityTargets(qualityStepsFallback, qualityStepsCandidates);
    const qualityValue = telaQualityFromSteps(std.steps, qualityTargets);
    const renderQualityInput = () => {
        const options = [
            ...telaQualityOptions(qualityTargets),
            ...(qualityValue === "custom"
                ? [{ value: "custom" as const, label: `自定义 · ${String(std.steps)} 步` }]
                : []),
        ];
        return (
            <div key="quality" className="param-field">
                <div className="param-field__label">
                    <span>质量</span>
                    <span className="param-field__meta">采样精细度 · 对应步数</span>
                </div>
                <Select
                    size="small"
                    style={{ width: "100%" }}
                    value={qualityValue}
                    options={options}
                    onChange={(next) => setStd((prev) => {
                        const merged: Record<string, ParamValue> = { ...prev };
                        const steps = telaQualityToSteps(next as "standard" | "fast" | "fine", qualityTargets);
                        if (steps === undefined) delete merged.steps;
                        else merged.steps = steps;
                        return merged;
                    })}
                />
            </div>
        );
    };

    // 试用页只对当前能力展示可操作的标准参数：Tela 主区只放时长/尺寸/质量，其余进高级折叠
    const rawJsonInput = (
        <Input.TextArea
            value={advanced}
            onChange={(event) => setAdvanced(event.target.value)}
            placeholder='{"overrides": {"311.text": "..."}, "seed": 42}'
            autoSize={{ minRows: 2, maxRows: 6 }}
            style={{ fontFamily: "ui-monospace, monospace", fontSize: 12 }}
        />
    );

    // 非 Tela 模型仍按 parameter_spec 通用渲染；Tela 主区只放时长/尺寸/质量，其余进高级折叠
    const visibleStandardParams = standardParams;
    const telaPrimaryParams = useMemo(
        () => TELA_PRIMARY_FIELDS.filter((param) => standardParams.includes(param)),
        [standardParams],
    );
    const telaAdvancedFields = useMemo(
        () => (tela ? telaAdvancedParams(standardParams, std) : []),
        [tela, standardParams, std],
    );

    const paramSummary = cap === "text"
        ? `${CHAT_PARAMS.filter((param) => std[param.key] !== undefined).length} 个对话参数`
        : tela
            ? `时长 · 尺寸 · 质量 + ${telaAdvancedFields.length} 项高级`
            : `${visibleStandardParams.length} 个标准参数 · ${customFields.length} 个模型字段`;

    const modelGroups = useMemo(() => {
        const groups = new Map<string, { label: string; options: Array<{ value: string; label: string }> }>();
        for (const model of byCap[cap]) {
            const group = model.channel || "默认";
            if (!groups.has(group)) groups.set(group, { label: group, options: [] });
            groups.get(group)!.options.push({ value: model.id, label: model.id });
        }
        return [...groups.values()];
    }, [byCap, cap]);

    /* -------------------------------------------------------------- 渲染 */

    return (
        <div className="engine-page">
            <div className="page-header">
                <div>
                    <Typography.Title level={4} style={{ margin: 0 }}>试用</Typography.Title>
                    <Typography.Text type="secondary">
                        与客户端同一条接口链路：选模型、写提示词，需要时挂参考素材，Ctrl/⌘+Enter 直接发送。
                    </Typography.Text>
                </div>
                <Space wrap>
                    {searchParams.has("fromLibrary") && <Link to={libraryReturnPath(searchParams)}>返回工作流库</Link>}
                    <Button size="small" onClick={refresh} loading={loading}>刷新模型</Button>
                </Space>
            </div>

            <Card size="small" title="请求">
                <Tabs
                    size="small"
                    activeKey={cap}
                    onChange={(key) => setCap(key as Cap)}
                    items={caps.length ? caps.map((key) => ({
                        key,
                        label: <Space size={6}>{CAP_LABEL[key]}<Tag color={CAP_COLOR[key]} style={{ marginInlineEnd: 0 }}>{byCap[key].length}</Tag></Space>,
                    })) : [{ key: "text", label: "文字", disabled: true }]}
                />
                <div className="form-stack">

                    <div className="field">
                        <div className="field__label">
                            模型<span className="req">*</span>
                            <span className="field__hint">
                                {detail?.run_target ? `运行位置 ${detail.run_target}` : "选一个已暴露的模型"}
                            </span>
                        </div>
                        <Space size={12} wrap align="center">
                            <Select
                                style={{ width: 360, maxWidth: "100%" }}
                                showSearch
                                value={activeModel}
                                onChange={(value) => setSelected((prev) => ({ ...prev, [cap]: value }))}
                                placeholder="选模型"
                                options={modelGroups}
                                optionFilterProp="label"
                            />
                            {cap === "text" ? (
                                <Space size={7}>
                                    <Switch size="small" checked={stream} onChange={setStream} />
                                    <Typography.Text style={{ fontSize: 12 }}>流式返回</Typography.Text>
                                </Space>
                            ) : (
                                <Tooltip title="只校验生成参数，不创建生成任务">
                                    <Space size={7}>
                                        <Switch aria-label="只校验不生成" size="small" checked={dryRun} onChange={setDryRun} />
                                        <Typography.Text style={{ fontSize: 12 }}>只校验不生成</Typography.Text>
                                    </Space>
                                </Tooltip>
                            )}
                            {tela && <Space size={7}>
                                <Switch aria-label="生成中预览" size="small" checked={telaPreview} onChange={setTelaPreview} />
                                <Tooltip title="开启时强制启用本次预览；关闭时沿用工作流或服务默认设置"><Typography.Text style={{ fontSize: 12 }}>强制开启预览</Typography.Text></Tooltip>
                            </Space>}
                        </Space>
                    </div>

                    {tela && <div className="field">
                        <div className="field__label">关键帧<span className="field__hint">首尾帧独立于下方参考素材</span></div>
                        <Space wrap>{(["first_frame", "last_frame"] as const).map(key => <label key={activeModel + key}>
                            {key === "first_frame" ? "首帧" : "尾帧"}{detail?.required_frame_inputs?.includes(key) ? "（必填）" : "（可选）"}
                            <input type="file" accept="image/png,image/jpeg,image/webp" onChange={event => {
                                const file = event.target.files?.[0];
                                if (file) setPins(prev => ({...prev, [key]: file}));
                                event.target.value = "";
                            }} />
                            {pins[key] && <span>{pins[key]?.name} <Button size="small" onClick={event => {
                                event.preventDefault(); setPins(prev => { const next = {...prev}; delete next[key]; return next; });
                            }}>移除</Button></span>}
                        </label>)}</Space>
                    </div>}
                    {/* 参考素材：缩略图 chips + 点击/拖拽/粘贴上传 */}
                    <div className="field">
                        <div className="field__label">
                            参考素材
                            <span className="field__hint">{slotHint}</span>
                        </div>
                        <div
                            ref={dropRef}
                            className={`dropzone${dragging ? " is-dragging" : ""}`}
                            onPaste={onPaste}
                            onClick={() => { if (refs.length < MAX_REFS) fileInputRef.current?.click(); }}
                        >
                            {refs.length ? refs.map((ref) => (
                                <div className="dropzone__thumb" key={ref.uid}>
                                    {ref.isImage ? (
                                        <img src={ref.url} alt={ref.name} title={`${ref.name}（${ref.kind}）`} />
                                    ) : (
                                        <div className="dropzone__file" title={`${ref.name}（${ref.kind}）`}>
                                            <span style={{ fontSize: 15 }}>{ref.kind === "videos" ? "🎬" : "🎵"}</span>
                                            <span>{ref.name}</span>
                                        </div>
                                    )}
                                    <Button
                                        size="small"
                                        type="text"
                                        aria-label={`移除 ${ref.name}`}
                                        onClick={(event) => { event.stopPropagation(); removeRef(ref.uid); }}
                                        style={{ position: "absolute", top: -7, right: -7, minWidth: 17, height: 17, padding: 0, borderRadius: 9, background: "var(--ant-color-bg-container)", border: "1px solid var(--ant-color-border)", fontSize: 11, lineHeight: "15px" }}
                                    >
                                        ×
                                    </Button>
                                </div>
                            )) : (
                                <span className="dropzone__empty">拖拽文件到此，或 Ctrl+V 粘贴图片，也可以点击添加</span>
                            )}
                            <span className="dropzone__count">{refs.length}/{MAX_REFS}</span>
                            <input
                                ref={fileInputRef}
                                type="file"
                                multiple
                                hidden
                                accept={cap === "text" || cap === "image" ? "image/*" : cap === "video" ? "image/*,video/*" : "audio/*,image/*"}
                                onChange={(event) => {
                                    addFiles(Array.from(event.target.files ?? []));
                                    event.target.value = "";
                                }}
                            />
                        </div>
                    </div>

                    <div className="field">
                        <div className="field__label">
                            提示词<span className="req">*</span>
                            <span className="field__hint">{prompt.length} 字 · Ctrl/⌘+Enter {cap !== "text" && dryRun ? "校验" : "发送"}</span>
                        </div>
                        <Input.TextArea
                            value={prompt}
                            onChange={(event) => setPrompt(event.target.value)}
                            onPaste={onPaste}
                            placeholder={`描述你想要的${CAP_LABEL[cap]}内容，或用「填示例」放一段现成的提示词`}
                            autoSize={{ minRows: 4, maxRows: 10 }}
                            onKeyDown={(event) => {
                                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
                            }}
                        />
                    </div>

                    <div className="form-actions">
                        <Button size="small" type="text" onClick={() => setPrompt(EXAMPLE[cap])}>填示例</Button>
                        <Button size="small" type="text" onClick={() => setAttempts([])} disabled={!attempts.length}>清空结果</Button>
                        <span className="grow" />
                        <Button size="small" title="停止本页等待；不等于取消服务端任务" onClick={() => lifecycle.stop()} disabled={!running}>停止等待</Button>
                        {cap !== "text" && !dryRun ? <Button size="small" onClick={() => submit(true)} disabled={running || !activeModel || detailLoading}>校验参数</Button> : null}
                        <Button type="primary" loading={running} onClick={() => submit()} disabled={!activeModel}>{cap !== "text" && dryRun ? "校验参数" : "发送"}</Button>
                    </div>
                </div>
            </Card>

            <Collapse
                size="small"
                activeKey={paramsOpen}
                onChange={(keys) => setParamsOpen(Array.isArray(keys) ? keys : [keys])}
                items={[{
                    key: "",
                    label: (
                        <Space size={8} wrap>
                            <span>{cap === "text" ? "对话参数" : "模型参数"}</span>
                            <Typography.Text type="secondary" style={{ fontSize: 11 }}>{paramSummary}</Typography.Text>
                            {requiredMissing ? <Tag color="red" style={{ marginInlineEnd: 0 }}>{requiredMissing} 项必填未填</Tag> : null}
                            {cap !== "text" && detail?.run_target ? <Tag color={detail.run_target === "cloud" ? "gold" : "default"} style={{ marginInlineEnd: 0 }}>运行位置 {detail.run_target}</Tag> : null}
                        </Space>
                    ),
                    children: cap === "text" ? (
                        <Space direction="vertical" size={8} style={{ width: "100%" }}>
                            <Input.TextArea
                                value={systemPrompt}
                                onChange={(event) => setSystemPrompt(event.target.value)}
                                placeholder="system（可选）"
                                autoSize={{ minRows: 1, maxRows: 3 }}
                            />
                            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 10 }}>
                                {CHAT_PARAMS.map((param) => (
                                    <div key={param.key}>
                                        <Typography.Text style={{ fontSize: 12 }}>{param.label}</Typography.Text>
                                        {param.type === "number" ? (
                                            <InputNumber
                                                size="small"
                                                style={{ width: "100%" }}
                                                value={std[param.key] as number | undefined}
                                                onChange={(next) => setStd((prev) => ({ ...prev, [param.key]: next ?? undefined }))}
                                                placeholder={param.placeholder}
                                            />
                                        ) : param.type === "select" ? (
                                            <Select
                                                size="small"
                                                style={{ width: "100%" }}
                                                allowClear
                                                value={std[param.key] as string | undefined}
                                                onChange={(next) => setStd((prev) => ({ ...prev, [param.key]: next }))}
                                                options={readFieldOptions(param.options).map((option) => ({ value: String(option), label: option === "" ? "（不传）" : String(option) }))}
                                            />
                                        ) : (
                                            <Input
                                                size="small"
                                                value={std[param.key] as string | undefined}
                                                onChange={(event) => setStd((prev) => ({ ...prev, [param.key]: event.target.value }))}
                                                placeholder={param.placeholder}
                                            />
                                        )}
                                    </div>
                                ))}
                            </div>
                        </Space>
                    ) : (
                        <Spin spinning={detailLoading}>
                            <Space direction="vertical" size={12} style={{ width: "100%" }}>
                                <Space size={10} wrap>
                                    {detail?.standard_params?.supported?.length ? (
                                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                            {tela
                                                ? "时长、尺寸、质量三项即可生成；帧数、采样、音频、种子等收进下方「高级参数」，Sigma 序列由模型预设决定。"
                                                : `已支持：${detail.standard_params.supported.join(" / ")}`}
                                        </Typography.Text>
                                    ) : null}
                                    {!tela && unboundParamCount ? (
                                        <Space size={4}>
                                            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                                还有 {unboundParamCount} 个标准参数没绑定字段（显示全部）
                                            </Typography.Text>
                                            <Switch size="small" checked={showAllFields} onChange={setShowAllFields} />
                                        </Space>
                                    ) : null}
                                </Space>
                                {tela ? (
                                    <div className="param-grid param-grid--primary">
                                        {telaPrimaryParams.map((param) => renderStandardInput(param))}
                                        {renderQualityInput()}
                                    </div>
                                ) : visibleStandardParams.length ? (
                                    <div className="param-grid">
                                        {visibleStandardParams.map((param) => renderStandardInput(param))}
                                    </div>
                                ) : (
                                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                        这个模型没绑定标准参数，直接填下面的模型字段，或用原始 JSON。
                                    </Typography.Text>
                                )}

                                {tela && telaAdvancedFields.length ? (
                                    <details className="param-details param-advanced">
                                        <summary>
                                            高级参数
                                            <small>帧数、采样步数、CFG、采样器、音频、种子、负面提示词；通常保持默认即可</small>
                                        </summary>
                                        <div className="param-grid">
                                            {telaAdvancedFields.map((param) => renderStandardInput(param))}
                                        </div>
                                    </details>
                                ) : null}

                                {customFields.length ? (
                                    <div className="form-section">
                                        <div className="form-section__title">
                                            模型字段
                                            <small>直接写进 params，优先级高于标准参数</small>
                                        </div>
                                        <div className="param-grid">
                                            {customFields.map((spec) => (
                                                <div key={spec.id} className="param-field">
                                                    <div className="param-field__label">
                                                        <span>{spec.name || spec.id}</span>
                                                        <span className="param-field__meta">
                                                            {spec.node && spec.input ? `${spec.node}.${spec.input}` : spec.type}
                                                        </span>
                                                        {spec.required ? <span className="req">*</span> : null}
                                                    </div>
                                                    {renderFieldInput(spec)}
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                ) : null}

                                {!tela ? <div>
                                    <div className="form-section__title">
                                        动态 LoRA
                                        <small>实验性 · 每次请求现场追加到原有链尾（保留工作流自带 LoRA），强度 0–2</small>
                                    </div>
                                    {loraRows.map((row, index) => (
                                        <Space key={index} size={6} style={{ display: "flex", marginBottom: 6 }}>
                                            <Input
                                                size="small"
                                                style={{ width: 250 }}
                                                value={row.name}
                                                placeholder="文件名，如 xxx.safetensors"
                                                onChange={(event) => setLoraRows((prev) => prev.map((item, i) => i === index ? { ...item, name: event.target.value } : item))}
                                            />
                                            <InputNumber
                                                size="small"
                                                min={0}
                                                max={2}
                                                step={0.05}
                                                value={row.strength}
                                                onChange={(next) => setLoraRows((prev) => prev.map((item, i) => i === index ? { ...item, strength: next ?? undefined } : item))}
                                            />
                                            <Button size="small" type="text" danger onClick={() => setLoraRows((prev) => prev.filter((_, i) => i !== index))}>删除</Button>
                                        </Space>
                                    ))}
                                    <Button size="small" type="dashed" onClick={() => setLoraRows((prev) => [...prev, { name: "", strength: 0.8 }])}>+ 添加 LoRA</Button>

                                    <Divider style={{ margin: "6px 0" }} />
                                    <Space size={6} wrap style={{ marginBottom: 6 }}>
                                        <Typography.Text style={{ fontSize: 12 }}>风格配方</Typography.Text>
                                        <Input
                                            size="small"
                                            style={{ width: 160 }}
                                            value={recipeName}
                                            placeholder="配方名（保存/改名）"
                                            onChange={(event) => setRecipeName(event.target.value)}
                                        />
                                        <Select
                                            size="small"
                                            style={{ width: 200 }}
                                            value={selectedRecipe}
                                            placeholder="选择本底模的配方"
                                            allowClear
                                            onChange={(value) => { setSelectedRecipe(value); if (value) applyRecipe(value); }}
                                            options={recipes.map((recipe) => ({
                                                value: recipe.id,
                                                label: recipe.missing?.length ? `${recipe.label} ⚠` : recipe.label,
                                            }))}
                                        />
                                        <Button size="small" type="primary" onClick={saveRecipe}>保存当前 LoRA</Button>
                                        <Button size="small" disabled={!selectedRecipe} onClick={() => selectedRecipe && applyRecipe(selectedRecipe)}>应用</Button>
                                        <Button size="small" danger disabled={!selectedRecipe} onClick={() => selectedRecipe && removeRecipe(selectedRecipe)}>删除</Button>
                                    </Space>
                                    {recipes.find((recipe) => recipe.id === selectedRecipe)?.missing?.length ? (
                                        <Alert
                                            type="warning"
                                            showIcon
                                            style={{ marginBottom: 6, fontSize: 11 }}
                                            message={recipes.find((recipe) => recipe.id === selectedRecipe)?.missing?.join("；") ?? ""}
                                        />
                                    ) : null}
                                    <Typography.Text type="secondary" style={{ fontSize: 10, display: "block" }}>
                                        配方按底模隔离、最多 10 条 LoRA；应用只回填动态区（追加到工作流原链）。H3 LoRA 不走这条链路。
                                    </Typography.Text>
                                </div> : null}

                                <div>
                                    {tela ? (
                                        // 试用页默认收敛为下拉；原始 JSON 只作专家入口，默认收起
                                        <details className="param-details">
                                            <summary>
                                                原始 JSON（高级）
                                                <small>整包覆盖：写什么发什么，最后与上面的字段合并</small>
                                            </summary>
                                            {rawJsonInput}
                                        </details>
                                    ) : (
                                        <>
                                            <div className="form-section__title">
                                                原始 JSON
                                                <small>整包覆盖：写什么发什么，最后与上面的字段合并</small>
                                            </div>
                                            {rawJsonInput}
                                        </>
                                    )}
                                </div>
                            </Space>
                        </Spin>
                    ),
                }]}
            />

            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                {cap === "text" ? "POST /v1/chat/completions" : cap === "image" ? "POST /v1/images/generations" : cap === "video" ? "POST /v1/videos" : "POST /v1/audio/speech"}
                ，与客户端完全同一条链路；「调试」页打开 mock 时这里是假产物。
            </Typography.Text>

            {attempts.length ? attempts.map((attempt) => (
                <AttemptCard
                    key={attempt.key}
                    attempt={attempt}
                    capLabel={CAP_LABEL[attempt.cap]}
                    capColor={CAP_COLOR[attempt.cap]}
                />
            )) : (
                <Card size="small">
                    <Empty description="还没有请求：选个模型，写点内容，点发送（或 Ctrl/⌘+Enter）" />
                </Card>
            )}
        </div>
    );
}
