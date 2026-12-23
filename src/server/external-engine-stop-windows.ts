// Windows PowerShell 5+, system executable only. The validated process handle,
// not the numeric PID or a process name, is used for termination and the wait.
export const windowsEngineProbe = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$q = ([Console]::In.ReadToEnd() | ConvertFrom-Json)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class EngineInstance {
 [DllImport("kernel32.dll",SetLastError=true)] public static extern SafeProcessHandle OpenProcess(uint access,bool inherit,int pid);
 [DllImport("kernel32.dll",SetLastError=true)] public static extern bool GetProcessTimes(SafeProcessHandle h,out long born,out long exit,out long kernel,out long user);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] public static extern bool QueryFullProcessImageName(SafeProcessHandle h,uint flags,StringBuilder s,ref uint capacity);
 [DllImport("kernel32.dll",SetLastError=true)] public static extern uint WaitForSingleObject(SafeProcessHandle h,uint milliseconds);
 [DllImport("kernel32.dll",SetLastError=true)] public static extern bool TerminateProcess(SafeProcessHandle h,uint exitCode);
 [DllImport("shell32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CommandLineToArgvW(string text,out int count);
 [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr ptr);
 public static string[] Arguments(string cmd) {
   int n; var ptr=CommandLineToArgvW(cmd,out n);
   if(ptr==IntPtr.Zero) throw new InvalidOperationException();
   try { var a=new string[n]; for(int i=0;i<n;i++) a[i]=Marshal.PtrToStringUni(Marshal.ReadIntPtr(ptr,i*IntPtr.Size)); return a; }
   finally {LocalFree(ptr);}
 }
}
'@
function Get-Listeners {
    $addresses = if ($q.family -eq 4) { @('127.0.0.1','0.0.0.0','::') }
        elseif ($q.family -eq 6) { @('::1','::') }
        else { @('127.0.0.1','0.0.0.0','::1','::') }
    @(Get-NetTCPConnection -State Listen -LocalPort ([int]$q.port) -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -in $addresses } |
        Sort-Object OwningProcess, LocalAddress)
}
function Get-Key($rows) {
    (@($rows | ForEach-Object { "$($_.OwningProcess)/$($_.LocalAddress):$($_.LocalPort)" }) -join ',')
}
function Observe {
    $rows = @(Get-Listeners)
    $pids = @($rows | ForEach-Object { $_.OwningProcess } | Select-Object -Unique)
    if ($pids.Count -ne 1 -or [int]$pids[0] -le 4 -or [int]$pids[0] -eq $PID) { return $null }
    [int]$id = $pids[0]
    # SYNCHRONIZE | QUERY_LIMITED_INFORMATION; add TERMINATE only for explicit stop.
    [uint32]$access = 0x101000
    if ($null -ne $q.target) { $access = $access -bor 1 }
    $h = [EngineInstance]::OpenProcess($access,$false,$id)
    if ($h.IsInvalid) { $h.Dispose(); return $null }
    try {
        [long]$born = 0; [long]$exitTime = 0; [long]$kernel = 0; [long]$usr = 0
        if (-not [EngineInstance]::GetProcessTimes($h,[ref]$born,[ref]$exitTime,[ref]$kernel,[ref]$usr)) { return $null }
        $buf = New-Object System.Text.StringBuilder 32768
        [uint32]$len = $buf.Capacity
        if (-not [EngineInstance]::QueryFullProcessImageName($h,0,$buf,[ref]$len)) {return $null}
        $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $id) -Property CommandLine
        $cmd = [string]$proc.CommandLine
        if ([string]::IsNullOrEmpty($cmd)) {return $null}
        $key = Get-Key $rows
        $exe = $buf.ToString()
        $argv = @([EngineInstance]::Arguments($cmd))
        $cwd = ''
        # Win32_Process has no CurrentDirectory property. A relative ComfyUI
        # entry point is only accepted with the actual process cwd from psutil,
        # typically installed with ComfyUI. Call the operator-configured Python
        # only, not an executable selected by a remote client or process args.
        if ($q.driver -eq 'comfyui') {
            $i = 1
            while ($i -lt $argv.Count -and $argv[$i] -cmatch '^-[BEIObqSsuv]+$') { $i++ }
            if ($i -lt $argv.Count -and $argv[$i] -eq '--') { $i++ }
            if ($i -lt $argv.Count -and -not [IO.Path]::IsPathRooted($argv[$i]) -and $argv[$i] -notmatch '^-') {
                if ([string]::IsNullOrEmpty($q.executable) -or $exe -ine [IO.Path]::GetFullPath($q.executable) -or
                    [IO.Path]::GetFileName($exe) -notmatch '^python(w|3([.][0-9]+)?)?[.]exe$') { return $null }
                $cwdData = & $exe '-I' '-c' 'import sys,psutil,base64; print(base64.b64encode(psutil.Process(int(sys.argv[1])).cwd().encode()).decode())' ([string]$id) 2>$null
                if ($LASTEXITCODE -ne 0 -or $null -eq $cwdData -or @($cwdData).Count -ne 1) {return $null}
                $cwd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$cwdData))
                if (-not [IO.Path]::IsPathRooted($cwd)) {return $null}
            }
        }
        $hash = [Security.Cryptography.SHA256]::Create()
        try {
            $raw = [Text.Encoding]::UTF8.GetBytes($exe + [char]0 + $cwd + [char]0 + $cmd + [char]0 + $key)
            $sig = ([BitConverter]::ToString($hash.ComputeHash($raw))).Replace('-','').ToLowerInvariant()
        } finally { $hash.Dispose() }
        if ((Get-Key @(Get-Listeners)) -cne $key -or [EngineInstance]::WaitForSingleObject($h,0) -ne 258) {return $null}
        if ($null -eq $q.target) {
            return @{pid=$id; born=([string]$born); signature=$sig; exe=$exe; cwd=$cwd; argv=$argv}
        }
        if (([int]$q.target.pid) -ne $id -or ([string]$q.target.born) -cne ([string]$born) -or ([string]$q.target.signature) -cne $sig) {throw 'instance changed'}
        if (-not [EngineInstance]::TerminateProcess($h,1)) {throw 'stop rejected'}
        if ([EngineInstance]::WaitForSingleObject($h,5000) -ne 0) {throw 'exit unverified'}
        return @{stopped=$true}
    } finally { $h.Dispose() }
}
try { [Console]::WriteLine((ConvertTo-Json -InputObject (Observe) -Depth 5 -Compress)) } catch { exit 2 }
`;
