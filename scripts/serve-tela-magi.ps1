# Starts the official Tela 0.6.4 (tela.exe) MAGI-2 server endpoint used by Media2API
# as the second Tela family (COMFYUI2API_TELA_MAGI_URL=http://127.0.0.1:8768).
#
# Both H3 (:8765) and MAGI-2 (:8768) run the official sfumato tela 0.6.4 binary.
# They stay as two resident endpoints because `--text-encoder` is a single global
# CLI option while the two families require different encoders. Media2API's
# takeTelaSubmissionTurn serializes their whole submission lifetime on the shared GPU.
#
# The MAGI-2 INT4 ConvRot checkpoint is ~245 GB and streams from disk:
#   * use the shared COMFYUI2API_TELA_VRAM_BUDGET / COMFYUI2API_TELA_RAM_BUDGET values
#     used by H3 as well; both default to Auto.
#   * keep --start-free: eager residency pins weights in VRAM and OOMs on a 32 GB card
#   * Auto lets Tela select its budgets from current device and workload state.
#
# Wan2.2_VAE.pth / ear_vae.pyt keep their original extensions but MUST contain
# official safetensors (converted once from the legacy AIwood PyTorch ZIP archives
# with scripts\convert-tela-vae.py). Upstream tela 0.6.4 has no .tmap support.
#
# Usage (from any PowerShell window):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\serve-tela-magi.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\serve-tela-magi.ps1 -Port 8768 -VramBudget 16gb

param(
    [int] $Port = 8768,
    [string] $VramBudget = $(if ($env:COMFYUI2API_TELA_VRAM_BUDGET) { $env:COMFYUI2API_TELA_VRAM_BUDGET } else { "auto" }),
    [string] $RamBudget = $(if ($env:COMFYUI2API_TELA_RAM_BUDGET) { $env:COMFYUI2API_TELA_RAM_BUDGET } else { "auto" }),
    [string] $Exe = $(if ($env:COMFYUI2API_TELA_MAGI_EXE) { $env:COMFYUI2API_TELA_MAGI_EXE } else { "D:\Tela\bin\tela.exe" }),
    [string] $ModelsRoot = $(if ($env:COMFYUI2API_TELA_MAGI_MODELS) { $env:COMFYUI2API_TELA_MAGI_MODELS } else { "D:\TelaMAGI2\models" }),
    [string] $WorkDir = $(if ($env:COMFYUI2API_TELA_MAGI_WORK) { $env:COMFYUI2API_TELA_MAGI_WORK } else { "D:\TelaMAGI2\work-serve" })
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) { throw "tela.exe not found: $Exe" }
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
$videoVae = if ($env:COMFYUI2API_TELA_MAGI_WAN) { $env:COMFYUI2API_TELA_MAGI_WAN } else { Join-Path $ModelsRoot 'vae\Wan2.2_VAE.pth' }
$audioVae = if ($env:COMFYUI2API_TELA_MAGI_EAR) { $env:COMFYUI2API_TELA_MAGI_EAR } else { Join-Path $ModelsRoot 'vae\ear_vae.pyt' }
foreach ($vae in @($videoVae, $audioVae)) {
    if (-not (Test-Safetensors $vae)) {
        throw "Official Tela 0.6.4 requires safetensors VAE: $vae. Convert the legacy PyTorch ZIP with scripts\convert-tela-vae.py."
    }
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
    '--spark', 'on',
    '--start-free',
    '--idle-unload-seconds', '0',
    '--work-dir', $WorkDir
)
& $Exe @a
exit $LASTEXITCODE
