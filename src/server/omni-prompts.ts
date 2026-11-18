/**
 * 全能模型内置提示词模板（解析 / 索引 / 路由）。
 *
 * 这些是「默认模板」：运行时优先读用户可编辑的覆盖值（LlmSettings / OmniConfig.indexPrompt），
 * 没有覆盖时用这里的内置版本。集中放一处，方便持续打磨；改动后需 npm run build 重启引擎生效。
 *
 * 模板里的占位符在分析/路由时用字符串替换注入，不用模板引擎：
 *   {{WORKFLOWS}}  工作流清单（解析）
 *   {{HINT}}       用户补充要求（可选）
 *   {{INDEX}}      索引/路由表（索引、路由）
 *   {{CANDIDATES}} 候选工作流清单（路由）
 *   {{SCENARIO}}   入参场景 text/single/multi（路由）
 */

/** 解析模板：一次性通览全部工作流，给每个分配「全局唯一、有区分度」的触发词。 */
export const DEFAULT_ANALYZE_PROMPT = `你是「全能模型」的工作流索引设计器。下面是一次性给出的【全部】候选工作流。请通览全局后，为每个工作流设计触发词——这些词将来要让 LLM 仅凭用户一句话就能选对工作流。

【硬性要求】
1. 触发词必须全局唯一：同一个词/同义词只能属于一个工作流，绝不允许两个工作流共用（例如「文生图」「出图」「图像编辑」「人物替换」这类泛词，不能在多个流里重复出现）。
2. 触发词要有区分度：写这个工作流【独有】的型号、风格、作者名、用途、特殊能力（例：Krea2、如梦摇光、MJ风格、自动色阶、姿态提取、Turbo 加速、四视图、扩图、反推提示词），让用户一提到它就能精确指向。
3. 禁止把通用动作词当区分词：「文生图/图生图/出图/生成图片/图像编辑/改图/人物替换/参考图/多图参考/图生视频/带音频视频/静态图/基础出图」这类词谁都能用，等于谁都不能用；只有当一个工作流的名字/标题里就带这个词、且没有第二个流也沾边时，才可保留给它。
4. 每项 2~8 个字或短词，2~5 项；写画面内容/风格/用途，不要写路径、.json、字段 id 或无意义碎片（at/to/name/value 之类）；也不要把「随机种子/步数/CFG/尺寸生成/分辨率」这类参数名当触发词——它们是控件的名字，不是用户会说的意图。
5. 必须覆盖清单里每一个工作流，workflow 字段逐字照抄，不要编造、不要遗漏。
6. 明显不适合自然语言命中的工作流 enabled=false，也要给触发词和理由。

【输出】只输出一个 JSON 对象，不要 markdown、不要解释：
{"recommendations":[{"workflow":"工作流名","triggers":["专属词1","专属词2"],"enabled":true,"reason":"为什么这些词只属于它"}]}

【全部工作流】
{{WORKFLOWS}}
{{HINT}}`;

/** 索引模板：把候选触发词汇总成一张路由表，确定性生成，不劳 LLM 输出大段。 */
export const DEFAULT_INDEX_PROMPT = `按用户提示词里的触发词匹配工作流：
{{INDEX}}
只在已勾选的候选里选；多个命中时选触发词最具体、最独有的一个；都不匹配则用入参场景对应的默认工作流。
{{HINT}}`;

/** 路由模板：运行时根据提示词选工作流。强调唯一命中与保守回退。 */
export const DEFAULT_ROUTE_PROMPT = `你是「全能模型」的路由器。根据用户提示词和入参场景，从候选工作流里选最匹配的一个。

【规则】
1. workflow 必须逐字照抄候选清单里的名字，不能编造。
2. 优先按触发词【精确匹配】；触发词表里每个词只属于一个工作流，命中即选它。
3. 多个命中时，选触发词更具体独有的那个（型号/风格词优于通用动作词）。
4. 都不匹配时：按入参场景（{{SCENARIO}}）对应的默认工作流选；候选项里若标注了默认也用它；仍没有就选第一个。
5. matchedTriggers 只填真正命中的词；reason 一句话说明命中依据或回退原因。

【输出】只输出一个 JSON 对象，不要 markdown、不要解释：
{"workflow":"候选工作流名","matchedTriggers":["命中的触发词"],"reason":"一句话理由"}

【候选与索引】
{{CANDIDATES}}
{{INDEX}}`;

export type OmniPromptKind = "analyze" | "index" | "route";

export function omniPromptDefaults(): Record<OmniPromptKind, string> {
    return {
        analyze: DEFAULT_ANALYZE_PROMPT,
        index: DEFAULT_INDEX_PROMPT,
        route: DEFAULT_ROUTE_PROMPT,
    };
}

/** 占位符替换：未提供的占位符替换为空串，避免 {{X}} 泄漏进提示词。 */
export function fillOmniPrompt(template: string, vars: Record<string, string>): string {
    return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => vars[key] ?? "");
}
