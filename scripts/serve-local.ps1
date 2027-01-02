# Run from a separate PowerShell process. No values are written to User or Machine scope.
[CmdletBinding()]
param(
    [switch] $CheckOnly,
    [switch] $UseUserEnvironment,
    [ValidateRange(1, 65535)] [int] $Port
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne 'Win32NT') { throw 'This helper is for Windows; use the serve CLI on other platforms.' }
$keys = @(
    'COMFYUI2API_TOKEN', 'MEDIA_ENGINE_TOKEN', 'COMFYUI2API_COMFY_URL', 'MEDIA_ENGINE_COMFY_URL',
    'COMFYUI2API_LAUNCH_ON_DEMAND', 'COMFYUI2API_LAUNCH_TIMEOUT_MS',
    'COMFYUI2API_LAUNCH_COMFYUI_EXE', 'COMFYUI2API_LAUNCH_COMFYUI_ROOT', 'COMFYUI2API_LAUNCH_COMFYUI_ARGS',
    'COMFYUI2API_TELA_URL', 'COMFYUI2API_TELA_VRAM_BUDGET', 'COMFYUI2API_TELA_RAM_BUDGET',
    'COMFYUI2API_LAUNCH_TELA_EXE', 'COMFYUI2API_LAUNCH_TELA_ARGS',
    'COMFYUI2API_LAUNCH_TELA_H3_ARGS', 'COMFYUI2API_LAUNCH_TELA_MAGI2_ARGS',
    'COMFYUI2API_TELA_MODEL', 'COMFYUI2API_TELA_API_KEY',
    'COMFYUI2API_TELA_MAGI_URL', 'COMFYUI2API_TELA_MAGI_MODEL', 'COMFYUI2API_TELA_MAGI_API_KEY'
)
foreach ($key in $keys) {
    $inherited = [Environment]::GetEnvironmentVariable($key, 'Process')
    $saved = [Environment]::GetEnvironmentVariable($key, 'User')
    if ($CheckOnly) {
        # Do not print paths, arguments, URLs, keys or tokens (even when they differ).
        [pscustomobject]@{ Name = $key; InProcess = ![string]::IsNullOrEmpty($inherited); InUser = ![string]::IsNullOrEmpty($saved); Same = [string]::Equals($inherited, $saved, [StringComparison]::Ordinal) }
    } elseif ($UseUserEnvironment) {
        # Explicit mode: User is authoritative for the listed keys, including keys removed since login.
        [Environment]::SetEnvironmentVariable($key, $saved, 'Process')
    }
}
if ($CheckOnly) { return }
$entry = Join-Path $PSScriptRoot '../dist/cli/serve.js'
if (!(Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Missing dist/cli/serve.js. Build this checkout first: npm run build' }
$cliArgs = @($entry, 'serve', '--host', '127.0.0.1')
if ($PSBoundParameters.ContainsKey('Port')) { $cliArgs += @('--port', [string]$Port) }
& node @cliArgs
exit $LASTEXITCODE
