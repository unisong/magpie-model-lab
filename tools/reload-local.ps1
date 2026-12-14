[CmdletBinding()]
param(
  [int]$Port = 3489,
  [int]$WaitSeconds = 10
)

$ErrorActionPreference = "Stop"

function Resolve-MagpieCli {
  $defaultPath = Join-Path $env:LOCALAPPDATA "Programs\magpie\magpie.com"
  if (Test-Path $defaultPath) { return $defaultPath }
  foreach ($name in @("magpie.com", "magpie")) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
  }
  throw "未找到 Magpie CLI（magpie.com），请确认已安装 Magpie。"
}

function Test-PortListening([int]$TargetPort) {
  $conns = Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction SilentlyContinue
  return [bool]$conns
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$magpie = Resolve-MagpieCli
$spec = $repoRoot

try {
  $listRaw = & $magpie plugin list --json 2>$null
  if ($LASTEXITCODE -eq 0 -and $listRaw) {
    $parsed = $listRaw | ConvertFrom-Json
    $items = if ($parsed.plugins) { $parsed.plugins } else { $parsed }
    $match = $items | Where-Object {
      $_.id -eq "magpie-pelican-bench" -or $_.name -eq "magpie-pelican-bench" -or $_.spec -eq $repoRoot -or $_.path -eq $repoRoot
    } | Select-Object -First 1
    if ($match) {
      if ($match.spec) { $spec = $match.spec }
      elseif ($match.path) { $spec = $match.path }
    }
  }
} catch {
  # Fall back to repoRoot directly
}

Write-Host "Reloading Magpie plugin: $spec"
& $magpie plugin off $spec
if ($LASTEXITCODE -ne 0) {
  throw "magpie plugin off 失败（退出码 $LASTEXITCODE）。"
}

$deadline = (Get-Date).AddSeconds($WaitSeconds)
while ((Test-PortListening -TargetPort $Port) -and (Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 250
}

if (Test-PortListening -TargetPort $Port) {
  Write-Warning "端口 $Port 在 ${WaitSeconds}s 内仍处于监听状态，继续尝试重新启用插件。"
}

& $magpie plugin on $spec
if ($LASTEXITCODE -ne 0) {
  throw "magpie plugin on 失败（退出码 $LASTEXITCODE）。"
}

$startDeadline = (Get-Date).AddSeconds($WaitSeconds)
while (-not (Test-PortListening -TargetPort $Port) -and (Get-Date) -lt $startDeadline) {
  Start-Sleep -Milliseconds 250
}

if (Test-PortListening -TargetPort $Port) {
  Write-Host "Model Lab local plugin reloaded and listening on 127.0.0.1:$Port"
} else {
  Write-Host "Model Lab plugin enabled ($spec). Service starts lazily when opened in Magpie or may need a moment."
}
