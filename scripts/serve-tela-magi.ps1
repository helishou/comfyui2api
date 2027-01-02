# Starts the AIwood Tela (tela-next.exe) MAGI-2 server endpoint used by Media2API
# as the second Tela family (COMFYUI2API_TELA_MAGI_URL=http://127.0.0.1:8768).
#
# The MAGI-2 INT4 ConvRot checkpoint is ~245 GB and streams from disk:
#   * always pass explicit --vram-budget / --ram-budget (this build treats "auto" as zero)
#   * keep --start-free: eager residency pins weights in VRAM and OOMs on a 32 GB card
#   * leave headroom for desktop/other GPU apps; 12gb VRAM fits when free VRAM is ~18 GB,
#     raise it (e.g. 20gb) when the GPU is otherwise idle.
#
# Wan2.2_VAE.pth / ear_vae.pyt may be either safetensors (passed directly) or
# PyTorch ZIP archives (read through Studio tensor maps wan.tmap / ear.tmap plus
# TELA_STUDIO_WAN / TELA_STUDIO_EAR). Auto-detect before serving.
#
# Usage (from any PowerShell window):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\serve-tela-magi.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\serve-tela-magi.ps1 -Port 8768 -VramBudget 16gb

param(
    [int] $Port = 8768,
    [string] $VramBudget = $(if ($env:COMFYUI2API_TELA_MAGI_VRAM) { $env:COMFYUI2API_TELA_MAGI_VRAM } else { "12gb" }),
    [string] $RamBudget = $(if ($env:COMFYUI2API_TELA_MAGI_RAM) { $env:COMFYUI2API_TELA_MAGI_RAM } else { "40gb" }),
    [string] $Exe = $(if ($env:COMFYUI2API_TELA_MAGI_EXE) { $env:COMFYUI2API_TELA_MAGI_EXE } else { "D:\TelaMAGI2\AIwood-MAGI2-VOVR\bin\tela-next.exe" }),
    [string] $StudioRoot = $(if ($env:COMFYUI2API_TELA_MAGI_STUDIO) { $env:COMFYUI2API_TELA_MAGI_STUDIO } else { "D:\TelaMAGI2\AIwood-MAGI2-VOVR" }),
    [string] $ModelsRoot = $(if ($env:COMFYUI2API_TELA_MAGI_MODELS) { $env:COMFYUI2API_TELA_MAGI_MODELS } else { "D:\TelaMAGI2\models" }),
    [string] $WorkDir = $(if ($env:COMFYUI2API_TELA_MAGI_WORK) { $env:COMFYUI2API_TELA_MAGI_WORK } else { "D:\TelaMAGI2\work-serve" }),
    [string] $Python = $(if ($env:COMFYUI2API_TELA_MAGI_PYTHON) { $env:COMFYUI2API_TELA_MAGI_PYTHON } else { "python" })
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) { throw "tela-next.exe not found: $Exe" }
foreach ($dir in @($ModelsRoot, $WorkDir)) {
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
}
function Test-Safetensors([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $fs = [IO.File]::OpenRead($Path)
    try {
        $head = New-Object byte[] 8
        if ($fs.Read($head, 0, 8) -ne 8) { return $false }
        $len = [BitConverter]::ToUInt64($head, 0)
        if ($len -le 0 -or $len -gt 67108864 -or ($fs.Length - 8) -lt $len) { return $false }
        $first = New-Object byte[] 1
        if ($fs.Read($first, 0, 1) -ne 1 -or $first[0] -ne 123) { return $false }
        return $true
    } finally { $fs.Dispose() }
}
$wan = if ($env:COMFYUI2API_TELA_MAGI_WAN) { $env:COMFYUI2API_TELA_MAGI_WAN } else { Join-Path $ModelsRoot 'vae\Wan2.2_VAE.pth' }
$ear = if ($env:COMFYUI2API_TELA_MAGI_EAR) { $env:COMFYUI2API_TELA_MAGI_EAR } else { Join-Path $ModelsRoot 'vae\ear_vae.pyt' }
$mapScript = Join-Path $StudioRoot 'tools\map_vae.py'
$tmapDir = Join-Path $StudioRoot 'cache'
if (Test-Safetensors $wan) {
    $videoVae = $wan
    Remove-Item Env:TELA_STUDIO_WAN -ErrorAction SilentlyContinue
} else {
    & $Python $mapScript wan --wan-file $wan
    if ($LASTEXITCODE -ne 0) { throw "map_vae.py wan failed with exit code $LASTEXITCODE" }
    $videoVae = Join-Path $tmapDir 'wan.tmap'
    $env:TELA_STUDIO_WAN = $wan
}
if (Test-Safetensors $ear) {
    $audioVae = $ear
    Remove-Item Env:TELA_STUDIO_EAR -ErrorAction SilentlyContinue
} else {
    & $Python $mapScript ear --ear-file $ear
    if ($LASTEXITCODE -ne 0) { throw "map_vae.py ear failed with exit code $LASTEXITCODE" }
    $audioVae = Join-Path $tmapDir 'ear.tmap'
    $env:TELA_STUDIO_EAR = $ear
}
$model = Join-Path $ModelsRoot 'diffusion_models'
$a = @(
    'serve', '--port', [string]$Port,
    '--models', $ModelsRoot,
    '--checkpoint', (Join-Path $model 'model.safetensors.index.json'),
    '--text-encoder', (Join-Path $ModelsRoot 'text_encoders\model.safetensors.index.json'),
    '--tokenizer', (Join-Path $ModelsRoot 'text_encoders\tokenizer.json'),
    '--turbo-vae', (Join-Path $ModelsRoot 'turbo_vae\model.safetensors'),
    '--audio-vae', $audioVae,
    '--audio-latent-stats', (Join-Path $model 'audio_latent_stats.safetensors'),
    '--video-vae', $videoVae,
    '--vram-budget', $VramBudget,
    '--ram-budget', $RamBudget,
    '--start-free',
    '--idle-unload-seconds', '0',
    '--work-dir', $WorkDir
)
& $Exe @a
exit $LASTEXITCODE
