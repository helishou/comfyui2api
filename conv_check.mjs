import { convertComfyWorkflowToApi } from './dist/workflows/comfyui-workflow-conversion.js';
import fs from 'node:fs';
const p = 'D:/ComfyUIV16/ComfyUI/custom_nodes/ComfyUI-Acheng-ShotVault/example_workflows/ShotVault_v5.8_H3_DualCore_Clean_Template.json';
const ui = JSON.parse(fs.readFileSync(p, 'utf8'));
let api;
try { api = convertComfyWorkflowToApi(ui); }
catch (e) { console.log('CONVERT_ERR', e.message); process.exit(0); }
const ids = Object.keys(api);
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let uuid = 0; const cts = {};
for (const id of ids) { const c = api[id].class_type || '?'; cts[c] = (cts[c] || 0) + 1; if (uuidRe.test(c)) uuid++; }
console.log('API节点数', ids.length, 'UUID class数', uuid);
console.log('class_type种类', Object.keys(cts).length);
for (const c of ['ShotVaultPlan', 'ShotVaultH3Conditioning', 'ShotVaultSave', 'ShotVaultAssemble', 'ShotVaultWindowGuider', 'ShotVaultLoopDispatch', 'SaveVideo', 'LoadAudio', 'LoadImage', 'UNETLoader', 'KSampler', 'SamplerCustomAdvanced', 'SetNode', 'GetNode', 'Reroute']) {
  if (cts[c]) console.log('  有', c, cts[c]);
}
for (const id of ids) {
  if (api[id].class_type === 'ShotVaultPlan') console.log('ShotVaultPlan@' + id, 'inputs=', Object.keys(api[id].inputs || {}));
  if (api[id].class_type === 'LoadImage') console.log('LoadImage@' + id, 'inputs=', JSON.stringify(api[id].inputs || {}));
  if (api[id].class_type === 'LoadAudio') console.log('LoadAudio@' + id, 'inputs=', JSON.stringify(api[id].inputs || {}));
}
fs.writeFileSync('C:/Users/wxy/AppData/Local/hermes/cache/scratch/shotvault_api.json', JSON.stringify(api));
console.log('SAVED');
