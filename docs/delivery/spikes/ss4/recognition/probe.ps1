# Runs INSIDE the service-account context (started by run-as-service.ps1). Windows PowerShell 5.1 compatible.
# Runs the recognizer helper on a few samples and writes JSON results plus context metadata to -Out. done.flag is last.
param([Parameter(Mandatory = $true)][string]$Out)
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $here 'recognizer-spike.exe'

function Invoke-Helper([string]$Name, [string[]]$HelperArgs) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = ($HelperArgs | ForEach-Object { '"' + $_ + '"' }) -join ' '
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $p = [System.Diagnostics.Process]::Start($psi)
  $stdoutTask = $p.StandardOutput.ReadToEndAsync()
  $stderrTask = $p.StandardError.ReadToEndAsync()
  $timedOut = -not $p.WaitForExit(20000)
  if ($timedOut) { try { $p.Kill() } catch {} }
  $p.WaitForExit()
  $sw.Stop()
  $o = $stdoutTask.Result
  $json = $null
  try { $json = $o | ConvertFrom-Json } catch {}
  $rec = [ordered]@{ name = $Name; args = $HelperArgs; exitCode = $p.ExitCode; timedOut = $timedOut; wallMs = [math]::Round($sw.Elapsed.TotalMilliseconds, 1); stdout = $o; stderr = $stderrTask.Result; parsedOk = ($null -ne $json) }
  ($rec | ConvertTo-Json -Depth 6) | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $Out ($Name + '.json'))
  return $rec
}

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$meta = [ordered]@{
  account         = $identity.Name
  userSid         = $identity.User.Value
  sessionId       = (Get-Process -Id $PID).SessionId
  userInteractive = [Environment]::UserInteractive
  userName        = $env:USERNAME
  profileDir      = $env:USERPROFILE
  time            = (Get-Date -Format o)
  psVersion       = $PSVersionTable.PSVersion.ToString()
  windows         = [Environment]::OSVersion.VersionString
}
($meta | ConvertTo-Json) | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $Out 'context.json')

$s = Join-Path $here 'samples'
$results = @()
$results += Invoke-Helper 'info' @('info')
$results += Invoke-Helper 'ocr-printed' @('ocr', (Join-Path $s 'printed-arial-11pt.png'))
$results += Invoke-Helper 'ocr-photo' @('ocr', (Join-Path $s 'photo-a-mild.jpg'))
$results += Invoke-Helper 'ink-analyzer-sentence' @('ink', (Join-Path $s 'stroke-scripts-sentence.json'), '--mode', 'analyzer')
$results += Invoke-Helper 'ink-recognizer-sentence' @('ink', (Join-Path $s 'stroke-scripts-sentence.json'), '--mode', 'recognizer')
$results += Invoke-Helper 'ink-analyzer-multiline' @('ink', (Join-Path $s 'stroke-futural-multiline.json'), '--mode', 'analyzer')
$results += Invoke-Helper 'ink-recognizer-multiline' @('ink', (Join-Path $s 'stroke-futural-multiline.json'), '--mode', 'recognizer')

$summary = $results | ForEach-Object {
  $j = $null; try { $j = $_.stdout | ConvertFrom-Json } catch {}
  $text = $null
  if ($j) { if ($j.text) { $text = $j.text } elseif ($j.analyzer -and $j.analyzer.text) { $text = $j.analyzer.text } elseif ($j.recognizer -and $j.recognizer.text) { $text = $j.recognizer.text } }
  [ordered]@{ name = $_.name; exitCode = $_.exitCode; ok = ($j -and $j.ok); wallMs = $_.wallMs; code = $(if ($j) { $j.code } else { $null }); error = $(if ($j) { $j.error } else { $_.stderr }); text = $text }
}
($summary | ConvertTo-Json -Depth 4) | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $Out 'summary.json')
'done' | Set-Content -LiteralPath (Join-Path $Out 'done.flag')
