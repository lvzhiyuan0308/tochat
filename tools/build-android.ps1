param(
  [string]$BaseToolchain = '',
  [string]$JavaHome = $env:JAVA_HOME,
  [string]$AndroidSdk = $env:ANDROID_HOME
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$androidGradle = Get-Content -LiteralPath "$projectRoot\mobile\android\app\build.gradle" -Raw
$versionMatch = [regex]::Match($androidGradle, "(?m)^\s*versionName\s+'([^']+)'")
if (!$versionMatch.Success) { throw 'Android versionName not found in app/build.gradle.' }
$packageVersion = $versionMatch.Groups[1].Value
if ($BaseToolchain) {
  $javaFolder = Get-ChildItem -LiteralPath $BaseToolchain -Directory -Filter 'jdk-17*' |
    Sort-Object Name -Descending | Select-Object -First 1
  if (!$javaFolder) { throw 'No jdk-17 directory found under -BaseToolchain.' }
  $JavaHome = $javaFolder.FullName
  $AndroidSdk = Join-Path $BaseToolchain 'sdk'
} elseif (!$AndroidSdk) {
  $AndroidSdk = $env:ANDROID_SDK_ROOT
}
if (!$JavaHome -or !(Test-Path -LiteralPath (Join-Path $JavaHome 'bin\java.exe') -PathType Leaf)) {
  throw 'Set JAVA_HOME or specify -JavaHome for JDK 17.'
}
if (!$AndroidSdk -or !(Test-Path -LiteralPath $AndroidSdk -PathType Container)) {
  throw 'Set ANDROID_HOME or specify -AndroidSdk.'
}
$env:JAVA_HOME = (Resolve-Path -LiteralPath $JavaHome).Path
$env:ANDROID_HOME = (Resolve-Path -LiteralPath $AndroidSdk).Path
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:PATH = "$env:JAVA_HOME\bin;$env:PATH"
New-Item -ItemType Directory -Force "$projectRoot\build\tmp" | Out-Null
# Keep Java's loopback socket paths away from Windows short TEMP paths.
$taskJavaOptions = "-Djava.io.tmpdir=$projectRoot\build\tmp -Djdk.net.unixdomain.tmpdir=$projectRoot\build\tmp"
$env:JAVA_TOOL_OPTIONS = "$env:JAVA_TOOL_OPTIONS $taskJavaOptions".Trim()
$sdkEscaped = $env:ANDROID_HOME.Replace('\','\\').Replace(':','\:')
Set-Content -LiteralPath "$projectRoot\mobile\android\local.properties" -Value "sdk.dir=$sdkEscaped" -Encoding ascii
Copy-Item "$projectRoot\desktop\ui\*" -Destination "$projectRoot\mobile\android\app\src\main\assets" -Force
Copy-Item -LiteralPath "$projectRoot\shared\bootstrap.json" -Destination "$projectRoot\mobile\android\app\src\main\assets\bootstrap.json" -Force
Push-Location "$projectRoot\mobile\android"
try {
  & .\gradlew.bat --no-daemon assembleDebug assembleRelease
  if ($LASTEXITCODE) { throw 'Android build failed' }
} finally { Pop-Location }
New-Item -ItemType Directory -Force "$projectRoot\dist\android" | Out-Null
Copy-Item -LiteralPath "$projectRoot\mobile\android\app\build\outputs\apk\debug\app-debug.apk" -Destination "$projectRoot\dist\android\ToChat-$packageVersion-debug.apk"
Copy-Item -LiteralPath "$projectRoot\mobile\android\app\build\outputs\apk\release\app-release-unsigned.apk" -Destination "$projectRoot\dist\android\ToChat-$packageVersion-release-unsigned.apk"
