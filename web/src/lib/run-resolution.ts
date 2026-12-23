import type { RecordedResolution, RunOutput } from "../api";
type Row = [string, string];
function pixels(raw?: string, kind = true): string | undefined {
    const m = /^(\d{1,5})x(\d{1,5})$/i.exec(raw ?? "");
    if (!m || Number(m[1]) < 1 || Number(m[2]) < 1) return;
    const short = Math.min(+m[1], +m[2]);
    const ladder = [240,360,480,540,576,720,900,1080,1440,2160,4320];
    const tier = ladder.find(p=>p===short) ?? ladder.find(p=>Math.abs(p-short)<=16);
    const dimension = m[1]+" × "+m[2];
    if (!kind) return dimension;
    return !tier ? dimension+"（短边 "+short+" px）" : (tier===short?"":"约 ")+tier+"P（"+dimension+"）";
}
// Old servers use one 'size' for either pixels, a tier or an aspect ratio. Treat these as distinct evidence.
export function resolutionRows(s:RecordedResolution = {}, standard:string|undefined, outputs:RunOutput[] = [], video=false): Row[] {
    const rows:Row[]=[];
    const ratio=s.aspectRatio ?? (/^(\d{1,3})\s*:\s*(\d{1,3})(?:\s*\([^)]*\))?$/.exec(standard??"")?.slice(1,3).join(":"));
    const known=s.recordedSize ?? (!s.submittedSize ? /^(\d{1,5})\s*[x×]\s*(\d{1,5})(?:\s*\([^)]*\))?$/i.exec(standard??"")?.slice(1,3).join("x") : undefined);
    const tier=s.submittedTier ?? (/^(?:\d{2,4}p|\d(?:\.\d)?k)$/i.test(standard??"") ? standard!.toUpperCase() : undefined);
    if(s.requestedTier || (s.requestedSize && s.requestedSize !== s.submittedSize)) {
        rows.push(["requested_resolution",[s.requestedTier,pixels(s.requestedSize,false)].filter(Boolean).join(" · ")]);
    }
    if(tier || s.submittedSize) rows.push(["submitted_resolution",[tier,pixels(s.submittedSize,video&&!tier)].filter(Boolean).join(" · ")]);
    else if(known) rows.push(["recorded_resolution",pixels(known,video)!]);
    if(s.firstPassEstimate && !s.submittedSize) rows.push(["first_pass_resolution",pixels(s.firstPassEstimate,true)!]);
    if(s.megapixels && !s.submittedSize && !s.firstPassEstimate) rows.push(["megapixels",s.megapixels+" MP"]);
    if(ratio) rows.push(["aspect_ratio",ratio]);
    const actual=[...new Set(outputs.flatMap(o=> {
        if(!o.width||!o.height) return [];
        const formatted=pixels(o.width+"x"+o.height, o.mimeType?.startsWith("video/") ?? video);
        return formatted?[formatted]:[];
    }))];
    if(actual.length) rows.push(["output_resolution",actual.join("；")]);
    if((ratio || video) && !rows.some(([key])=>key!=="aspect_ratio")) rows.unshift(["recorded_resolution","未记录"]);
    return rows;
}
