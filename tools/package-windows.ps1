param(
    [string]$NodePath = $env:TOCHAT_NODE_PATH,
    [string]$BridgePath = ''
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
if (!$NodePath) { $NodePath = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
$NodePath = (Get-Item -LiteralPath $NodePath -ErrorAction Stop).FullName
$nodeDir = Split-Path $NodePath -Parent
$nodeLicense = @('LICENSE','LICENSE.txt') | ForEach-Object { Join-Path $nodeDir $_ } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (!$nodeLicense) { throw 'The Node runtime must have its accompanying LICENSE or LICENSE.txt.' }
$packageVersion = (Get-Content -LiteralPath "$projectRoot\package.json" -Raw | ConvertFrom-Json).version
$portableRoot = "$projectRoot\build\portable-$(New-Guid)"
New-Item -ItemType Directory -Force $portableRoot,"$portableRoot\dist\windows","$portableRoot\runtime","$portableRoot\tools" | Out-Null
foreach ($dir in @('desktop','protocol','shared','node_modules')) { Copy-Item -LiteralPath "$projectRoot\$dir" -Destination $portableRoot -Recurse -Force }
Get-ChildItem -LiteralPath "$projectRoot\dist\windows" -Filter '*.dll' -File |
    Where-Object { $_.Name -ne 'toxbridge.dll' } |
    Copy-Item -Destination "$portableRoot\dist\windows" -Force
if (!$BridgePath) { $BridgePath = "$projectRoot\dist\windows\toxbridge.dll" }
Copy-Item -LiteralPath $BridgePath -Destination "$portableRoot\dist\windows\toxbridge.dll" -Force
Copy-Item -LiteralPath $NodePath -Destination "$portableRoot\runtime\node.exe" -Force
Copy-Item -LiteralPath $nodeLicense -Destination "$portableRoot\runtime\LICENSE.txt" -Force
New-Item -ItemType Directory -Force "$portableRoot\licenses" | Out-Null
Copy-Item -LiteralPath "$projectRoot\vendor\libsodium-cmake\libsodium\LICENSE" -Destination "$portableRoot\licenses\libsodium-LICENSE.txt" -Force
Copy-Item -LiteralPath "$projectRoot\vendor\libsodium-cmake\LICENSE" -Destination "$portableRoot\licenses\libsodium-cmake-LICENSE.txt" -Force
foreach ($name in @('package.json','package-lock.json','README.md','LICENSE','THIRD_PARTY_NOTICES.md','Start-ToChat.cmd')) { Copy-Item -LiteralPath "$projectRoot\$name" -Destination $portableRoot -Force }
foreach ($name in @('start-windows.ps1','start-dsh.ps1','start-dsh.mjs','tochat-dsh.patch.yml','patch-dsh-service.mjs','dsh-attachments.mjs')) {
    Copy-Item -LiteralPath "$projectRoot\tools\$name" -Destination "$portableRoot\tools" -Force
}
Compress-Archive -Path "$portableRoot\*" -DestinationPath "$projectRoot\dist\ToChat-$packageVersion-windows.zip" -Force

# Per-user EXE with the exact portable payload. No elevated installation or automatic launch.
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$meta = Join-Path $portableRoot 'version.cs'
Set-Content -LiteralPath $meta -Encoding ascii -Value ('[assembly: System.Reflection.AssemblyVersion("' + $packageVersion + '.0")]')
$zip = "$projectRoot\dist\ToChat-$packageVersion-windows.zip"
$setup = "$projectRoot\dist\ToChat-$packageVersion-Setup.exe"
& $compiler /nologo /codepage:65001 /optimize+ /target:winexe /platform:x64 /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll /reference:Microsoft.CSharp.dll "/resource:$zip,ToChat.zip" "/out:$setup" "$PSScriptRoot\WindowsSetup.cs" $meta
if ($LASTEXITCODE) { throw 'Windows setup build failed.' }
