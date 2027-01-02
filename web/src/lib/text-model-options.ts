type TextModelChoice = { id: string; qualifiedId: string; channel: string };

/** Empty value means inherit the current global default, not pin its current ID. */
export function textModelOptions(models: TextModelChoice[], defaultModel: string, current?: string) {
    const resolved = models.find(model => model.qualifiedId === defaultModel)
        ?? models.find(model => model.id === defaultModel);
    const name = resolved ? `${resolved.id}（${resolved.channel}）` : defaultModel;
    return [
        { value: "", label: name ? `使用默认文字模型（${name}）` : "使用默认文字模型" },
        ...models.map(model => ({ value: model.qualifiedId, label: `${model.id}（${model.channel}）` })),
        ...(current && !models.some(model => model.qualifiedId === current) ? [{ value: current, label: current }] : []),
    ];
}
