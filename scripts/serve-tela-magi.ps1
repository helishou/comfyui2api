# Starts the AIwood Tela (tela-next.exe) MAGI-2 server endpoint used by Media2API
# as the second Tela family (COMFYUI2API_TELA_MAGI_URL=http://127.0.0.1:8768).
#
# The MAGI-2 INT4 ConvRot checkpoint is ~245 GB and streams from disk:
#   * always pass explicit --vram-budget / --ram-budget (this build treats "auto" as zero)
#   * keep --start-free: eager residency pins weights in VRAM and OOMs on a 32 GB card
#   * leave headroom for desktop/other GPU apps; 12gb VRAM fits when free VRAM is ~18 GB,
#     raise it (e.g. 20gb) when the GPU is otherwise idle.
#
# Usage (from any PowerShell window):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\serve-tela-magi.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\serve-tela-magi.ps1 -Port 8768 -VramBudget 16gb

param(
    [int] $Port = 8768,
    [string] $VramBudget = $(if ($env:COMFYUI2API_TELA_MAGI_VRAM) { $env:COMFYUI2API_TELA_MAGI_VRAM } else { "12gb" }),
    [string] $RamBudget = $(if ($env:COMFYUI2API_TELA_MAGI_RAM) { $env:COMFYUI2API_TELA_MAGI_RAM } else { "40gb" }),
    [string] $Exe = $(if ($env:COMFYUI2API_TELA_MAGI_EXE) { $env:COMFYUI2API_TELA_MAGI_EXE } else { "D:\TelaMAGI2\AIwood-MAGI2-VOVR\bin\tela-next.exe" }),
    [string] $ModelsRoot = $(if ($env:COMFYUI2API_TELA_MAGI_MODELS) { $env:COMFYUI2API_TELA_MAGI_MODELS } else { "D:\TelaMAGI2\models" }),
    [string] $WorkDir = $(if ($env:COMFYUI2API_TELA_MAGI_WORK) { $env:COMFYUI2API_TELA_MAGI_WORK } else { "D:\TelaMAGI2\work-serve" })
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) { throw "tela-next.exe not found: $Exe" }
foreach ($dir in @($ModelsRoot, $WorkDir)) {
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
}
$model = Join-Path $ModelsRoot 'diffusion_models'
$a = @(
    'serve', '--port', [string]$Port,
    '--models', $ModelsRoot,
    '--checkpoint', (Join-Path $model 'model.safetensors.index.json'),
    '--text-encoder', (Join-Path $ModelsRoot 'text_encoders\model.safetensors.index.json'),
    '--tokenizer', (Join-Path $ModelsRoot 'text_encoders\tokenizer.json'),
    '--turbo-vae', (Join-Path $ModelsRoot 'turbo_vae\model.safetensors'),
    '--audio-vae', (Join-Path $ModelsRoot 'vae\ear_vae.pyt'),
    '--audio-latent-stats', (Join-Path $model 'audio_latent_stats.safetensors'),
    '--video-vae', (Join-Path $ModelsRoot 'vae\Wan2.2_VAE.pth'),
    '--vram-budget', $VramBudget,
    '--ram-budget', $RamBudget,
    '--start-free',
    '--idle-unload-seconds', '0',
    '--work-dir', $WorkDir
)
& $Exe @a
exit $LASTEXITCODE
