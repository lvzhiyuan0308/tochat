param([switch]$Install)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$runtime = Join-Path $env:APPDATA 'npm/dsh-runtime/node.exe'
if (!(Test-Path -LiteralPath $runtime)) { throw 'Install DeepSeek Harness before starting its ToChat profile.' }
$env:DSH_HOME = Join-Path $projectRoot 'data/dsh'
if ($Install) {
  & dsh plugin --profile web add dsh-web-service@0.10.4
  if ($LASTEXITCODE) { throw 'DSH plugin installation failed' }
}
& $runtime (Join-Path $PSScriptRoot 'patch-dsh-service.mjs') $env:DSH_HOME
if ($LASTEXITCODE) { throw 'DSH attachment adapter setup failed' }
& $runtime (Join-Path $PSScriptRoot 'start-dsh.mjs')
exit $LASTEXITCODE
