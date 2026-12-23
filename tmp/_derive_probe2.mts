import { evaluateDeriveExpr } from "../src/workflows/derive-expr.ts";
const X = "size.width*size.height/1048576";
const A = `clamp(round(${X}*10)/10,0.2,1)`;
const B = `clamp(round((${X}-0.9)/0.3)*0.3+0.9,1.2,2)`;
const W4 = `clamp((${X}-1.05)*1000,0,1)`;
const W98 = `clamp((${X}-0.96)*1000,0,1)*clamp((0.993-${X})*1000,0,1)`;
const raw = `(${A})*(1-${W4})+(${B})*${W4}`;
const expr = `round(((${raw})*(1-${W98})+0.98*${W98})*100)/100`;
console.log("len", expr.length);
console.log(expr);
const sizes = [[608,352],[736,416],[864,480],[960,544],[1056,608],[1152,640],[1216,672],[1280,736],[1344,768],[1376,768],[1504,832],[1664,928],[1824,1024],[1920,1088],[1600,896],[480,864],[544,960],[1088,1920]];
const allowed=[0.2,0.3,0.4,0.5,0.6,0.7,0.8,0.9,0.98,1.0,1.2,1.5,1.8,2.0];
for (const [w,h] of sizes) {
  const r = evaluateDeriveExpr(expr, { size: { width: w, height: h } });
  const ok = r.ok && allowed.includes((r as any).value);
  console.log(`${w}x${h} (${(w*h/1048576).toFixed(3)}) ->`, JSON.stringify(r), ok ? "ALLOWED" : "!!NOT IN LIST");
}
