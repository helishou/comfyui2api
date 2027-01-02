import { useEffect, useState } from "react";
import { Alert, Button, Input, Radio, Select, Space, Switch, Tag, Typography } from "antd";
import { PlusOutlined, ReloadOutlined } from "@ant-design/icons";
import { api, type TelaPreset } from "../../api";

export function TelaPresetCreate({ onCreated }: {onCreated:(preset:TelaPreset)=>void}) {
    const [family,setFamily] = useState<"h3"|"magi2">("magi2");
    const [title,setTitle] = useState("");
    const [checkpoint,setCheckpoint] = useState<string>();
    const [enabled,setEnabled] = useState(true);
    const [catalog,setCatalog] = useState<Awaited<ReturnType<typeof api.telaCheckpoints>>>();
    const [loading,setLoading] = useState(false);
    const [saving,setSaving] = useState(false);
    const [error,setError] = useState("");
    const [refresh,setRefresh] = useState(0);
    useEffect(()=>{
        const controller = new AbortController();
        setLoading(true);setCatalog(undefined);setError("");
        void api.telaCheckpoints(controller.signal,family).then(result=>{
            if (!controller.signal.aborted) setCatalog(result);
        }).catch(cause=>{if (!controller.signal.aborted) setError((cause as Error).message);})
        .finally(()=>{if (!controller.signal.aborted) setLoading(false);});
        return ()=>controller.abort();
    },[family,refresh]);
    const models = catalog?.sources?.tela.data ?? [];
    const valid = !!checkpoint && models.includes(checkpoint) && catalog?.enabled;
    const create = async () => {
        if (!valid || !checkpoint || saving) return;
        setSaving(true);setError("");
        try {
            const {preset}=await api.createTelaWorkflow({family,title:title.trim() || (family==="magi2"?"MAGI-2":"MiniMax H3")+" · Tela",checkpoint,llm:{enabled}});
            onCreated(preset);
        } catch(cause){setError((cause as Error).message);}
        finally{setSaving(false);}
    };
    return <Space direction="vertical" size={14} style={{width:"100%"}}>
        <Alert showIcon type="info" message="创建独立 Tela 工作流" description="无需 ComfyUI JSON。直接使用所选模型家族的原生参数；创建后继续编辑采样、LLM、预览及 LoRA。" />
        <Typography.Text type="secondary">模型家族</Typography.Text>
        <Radio.Group value={family} disabled={saving} onChange={e=>{const f=e.target.value as "h3"|"magi2";setFamily(f);setCheckpoint(undefined);setEnabled(f==="magi2");}} optionType="button" buttonStyle="solid" options={[{label:"MAGI-2",value:"magi2"},{label:"MiniMax H3",value:"h3"}]}/>
        <Input aria-label="Tela 工作流名称" value={title} onChange={e=>setTitle(e.target.value)} maxLength={200} placeholder={family==="magi2"?"MAGI-2 · Tela":"MiniMax H3 · Tela"} disabled={saving}/>
        <Space.Compact style={{width:"100%"}}>
            <Select aria-label="Tela 绑定模型" showSearch style={{width:"100%"}} value={checkpoint} onChange={setCheckpoint} placeholder="选择当前家族模型" loading={loading} disabled={saving}
                options={models.map(value=>({value,label:value}))} notFoundContent={loading?"读取目录中":"暂无已核验模型"} />
            <Button icon={<ReloadOutlined/>} disabled={saving} loading={loading} onClick={()=>setRefresh(v=>v+1)}>刷新</Button>
        </Space.Compact>
        {catalog?.error && <Alert type="warning" showIcon message={catalog.error}/>}
        {error && <Alert type="error" showIcon message={error}/>}
        <Space wrap><Switch aria-label="启用新工作流 LLM 前置解析" checked={enabled} onChange={setEnabled} disabled={saving}/><Typography.Text>LLM 前置解析</Typography.Text>{family==="magi2" && enabled && <Tag color="blue">自动匹配官方格式</Tag>}</Space>
        <Button type="primary" icon={<PlusOutlined/>} disabled={!valid || loading} loading={saving} onClick={()=>void create()}>创建 Tela 工作流</Button>
    </Space>;
}
