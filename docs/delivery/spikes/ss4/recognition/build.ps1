$ErrorActionPreference = 'Stop'
# Builds recognizer-spike.exe with the same toolchain discovery and flags as scripts/build-network-helper.ps1
# (vswhere -> vcvars64, /std:c++20 because C++/WinRT under C++17 pulls <experimental/coroutine>, windowsapp.lib).
$here = $PSScriptRoot
$locator = 'C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path -LiteralPath $locator)) { throw 'vswhere is missing.' }
$env:PATH = (Split-Path -Parent $locator) + ';' + $env:PATH
$installation = & $locator -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $installation) { throw 'MSVC x64 build tools are required.' }
$vcvars = Join-Path $installation 'VC\Auxiliary\Build\vcvars64.bat'
New-Item -ItemType Directory -Path (Join-Path $here 'build') -Force | Out-Null
Push-Location $here
try {
  $cmd = '"{0}" >nul && cl /nologo /std:c++20 /EHsc /O2 /W4 /Fo:build\ /Fe:build\recognizer-spike.exe native\recognizer-spike.cpp /link windowsapp.lib ole32.lib' -f $vcvars
  & cmd.exe /c $cmd
  if ($LASTEXITCODE -ne 0) { throw "Compilation failed with code $LASTEXITCODE." }
  Write-Host "built $here\build\recognizer-spike.exe"
} finally { Pop-Location }
