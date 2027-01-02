import test from "node:test";
import assert from "node:assert/strict";
import { compileMagi2Result, magi2System, magi2Context, renderMagi2Caption } from "./magi2-prompts.js";
import { emptyMedia } from "../runtime/input-media.js";

test("MAGI-2 local captions use Markdown structure, preserve Unicode, arrays and zero values", () => {
    const data = { global_caption: { core_caption: "雨天", continuity_requirements: ["同一角色", "同一场景"], empty:"" },
        shot_timeline: [{ shot_identifier:"shot_01", time_range_seconds:[0,6], shot_caption:"He says: 你好。\nThen walks." }],
        reference_bank:[], audio_event_timeline:[], visible_text:[], generation_requirements:[] };
    const out = compileMagi2Result("magi2-i2v",{caption:data},{seconds:6});
    assert.match(out,/# global_caption\n\ncore_caption:雨天/);
    assert.match(out,/continuity_requirements:同一角色 \| 同一场景/);
    assert.match(out,/## shot_timeline1\n\nshot_identifier:shot_01/);
    assert.match(out,/time_range_seconds:0 \| 6/);
    assert.match(out,/你好。\\nThen walks/);
    assert.doesNotMatch(out,/empty|# reference_bank/);
    assert.equal(renderMagi2Caption({field:false}),"field:false\n");
    assert.throws(()=>compileMagi2Result("magi2-i2v",{caption:data},{seconds:8}),/时长/);
    assert.throws(()=>compileMagi2Result("magi2-i2v",{caption:{...data,shot_timeline:[{time_range_seconds:[1,6]}]}},{seconds:6}),/时间轴/);
});
test("MAGI2 official formats distinguish local grouping and online labels",()=>{
    for(const format of ["magi2-t2v","magi2-i2v","magi2-r2v","magi2-guide"] as const) assert.match(magi2System(format),/不修改任何生成参数/);
    const context={media:emptyMedia(2)};
    assert.equal(compileMagi2Result("magi2-r2v",{prompt:"ref_1 walks past ref_2."},context),"ref_1 walks past ref_2.");
    assert.throws(()=>compileMagi2Result("magi2-r2v",{prompt:"ref_3"},context),/编号/);
    assert.throws(()=>compileMagi2Result("magi2-r2v",{prompt:"@Image1"},context),/编号/);
    assert.equal(compileMagi2Result("magi2-guide",{prompt:"@Image2"},context),"@Image2");
    assert.throws(()=>compileMagi2Result("magi2-guide",{prompt:"@Audio1"},context),/编号/);
});
test("MAGI2 context contains only scalar generation metadata and media counts",()=>{
    const fields=[{id:"d",node:"1",input:"duration",name:"Duration",type:"number" as const,role:"duration"},{id:"ratio",node:"1",input:"aspect_ratio",name:"Ratio",type:"dropdown" as const,role:"aspect_ratio"}];
    const result=magi2Context(fields,{d:7,ratio:"9:16",image:"private-url",apiKey:"private-key"},emptyMedia(3));
    assert.deepEqual(result,{seconds:7,aspectRatio:"9:16",media:emptyMedia(3)});
});
