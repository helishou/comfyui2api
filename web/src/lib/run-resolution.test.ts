import assert from "node:assert/strict";
import test from "node:test";
import { resolutionRows } from "./run-resolution";
test("ratio-only log never invents a tier, even in widescreen or portrait",()=>{
    assert.deepEqual(resolutionRows({},"16:9 (Widescreen)",[],true),[["recorded_resolution","未记录"],["aspect_ratio","16:9"]]);
    assert.deepEqual(resolutionRows({},undefined,[{url:"/v",mimeType:"video/mp4",width:896,height:1600}],true),[["output_resolution","约 900P（896 × 1600）"]]);
    assert.deepEqual(resolutionRows({},undefined,[{url:"/i",mimeType:"image/png",width:768,height:1344}]),[["output_resolution","768 × 1344"]]);
});
test("retain request, submitted and produced layers independently including custom pixels",()=>{
    assert.deepEqual(resolutionRows({requestedTier:"1080P",submittedSize:"864x480"},"16:9",[{url:"/v",mimeType:"video/mp4",width:1152,height:832}],true),[
      ["requested_resolution","1080P"],["submitted_resolution","480P（864 × 480）"],["aspect_ratio","16:9"],["output_resolution","1152 × 832（短边 832 px）"]]);
});
