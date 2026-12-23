import { evaluateDeriveExpr } from "../src/workflows/derive-expr.ts";

const A = "clamp(round(size.width*size.height/104857.6)/10,0.2,1)";
const B = "clamp(round((size.width*size.height/1048576-0.9)/0.3)*0.3+0.9,1.2,2)";
const W = "clamp((size.width*size.height/1048576-1.05)*1000,0,1)";
const expr = `(${A})*(1-${W})+(${B})*${W}`;
console.log("expr length", expr.length);
console.log(expr);
const sizes = [
 [608,352,0.2],[736,416,0.3],[864,480,0.4],[960,544,0.5],[1056,608,0.6],[1152,640,0.7],[1216,672,0.8],[1280,736,0.9],[1344,768,0.98],[1376,768,1.0],
 [1504,832,1.2],[1664,928,1.5],[1824,1024,1.8],[1920,1088,2.0],
 [1600,896,1.5],
];
for (const [w,h,want] of sizes) {
  const r = evaluateDeriveExpr(expr, { size: { width: w, height: h } });
  console.log(`${w}x${h} (${(w*h/1048576).toFixed(3)}) want ${want} ->`, r);
}
for (const [w,h] of [[480,864],[1280,720],[1920,1080],[1024,1024]]) {
  const r = evaluateDeriveExpr(expr, { size: { width: w, height: h } });
  console.log(`extra ${w}x${h} ->`, r);
}
