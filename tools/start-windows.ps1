param([switch]$AI, [string]$Model = 'qwen4-35b-a3b-ud-iq4_xs', [string]$BaseURL = 'http://127.0.0.1:8082/v1', [switch]$NoOpen)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$bundledNode = "$projectRoot\runtime\node.exe"
$workBuddyNode = 'C:\Users\lvzhiyuan\.workbuddy\binaries\node\versions\22.22.2-3\node.exe'
$nodePath = if (Test-Path -LiteralPath $bundledNode) { $bundledNode } elseif (Test-Path -LiteralPath $workBuddyNode) { $workBuddyNode } else { (Get-Command node.exe -ErrorAction Stop).Source }
if ($AI) {
    $env:LLM_BASE_URL = $BaseURL
    $env:LLM_MODEL = $Model
    if ($Model -eq 'qwen4-35b-a3b-ud-iq4_xs') {
        $env:LLM_VISION = '1'
        $env:LLM_CONTEXT_WINDOW = '131072'
    }
}
$env:TOCHAT_OPEN = if ($NoOpen) { '0' } else { '1' }
Push-Location $projectRoot
try { & $nodePath desktop/src/main.js } finally { Pop-Location }
