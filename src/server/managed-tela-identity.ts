import {randomBytes} from "node:crypto";
import {mkdirSync, readFileSync, writeFileSync, unlinkSync} from "node:fs";
import path from "node:path";

// Per-native-process capability. Never put it in a task, argv, log, browser response
// or public settings. A gateway restart may read the surviving child's jobs, but
// without the original ChildProcess handle it cannot acquire termination rights.
function file(dir:string,id:string) {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw new Error("invalid launch identity");
    return path.join(dir,"engine-private",id+".key");
}
export function issuePrivateTelaKey(dir:string,id:string) {
    const name=file(dir,id);
    mkdirSync(path.dirname(name),{recursive:true,mode:0o700});
    const value=randomBytes(32).toString("hex");
    writeFileSync(name,value,{flag:"wx",mode:0o600});
    return value;
}
export function readPrivateTelaKey(dir:string,id:string) {
    try { const value=readFileSync(file(dir,id),"utf8"); return /^[a-f0-9]{64}$/.test(value)?value:undefined; }
    catch { return undefined; }
}
export function forgetPrivateTelaKey(dir:string,id:string) {
    try { unlinkSync(file(dir,id)); } catch { /* Exit proof does not depend on cleanup. */ }
}
