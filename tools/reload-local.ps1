[CmdletBinding()]
param(
  [int]$Port = 3489,
  [int]$WaitSeconds = 10,
  [string]$Spec = "",
  [switch]$ForceStopStale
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
$resolvedSpec = if ($Spec) { $Spec } else { $repoRoot }

if (-not $Spec) {
  try {
    $listRaw = & $magpie plugin list --json 2>$null
    if ($LASTEXITCODE -eq 0 -and $listRaw) {
      $parsed = ($listRaw -join "`n") | ConvertFrom-Json
      $items = if ($parsed.plugins) { $parsed.plugins } else { $parsed }
      $match = $items | Where-Object {
        $_.spec -eq $repoRoot -or $_.path -eq $repoRoot
      } | Select-Object -First 1
      if (-not $match) {
        $match = $items | Where-Object {
          $_.id -eq "magpie-pelican-bench" -or $_.name -eq "magpie-pelican-bench" -or $_.spec -like "*magpie-pelican-bench*" -or $_.spec -like "*magpie-model-lab*"
        } | Select-Object -First 1
      }
      if ($match) {
        if ($match.spec) { $resolvedSpec = $match.spec }
        elseif ($match.path) { $resolvedSpec = $match.path }
      }
    }
  } catch {
    # Fall back to repoRoot directly
  }
}

Write-Host "Reloading Magpie plugin: $resolvedSpec"
& $magpie plugin off $resolvedSpec
if ($LASTEXITCODE -ne 0) {
  throw "magpie plugin off 失败（退出码 $LASTEXITCODE）。"
}

$deadline = (Get-Date).AddSeconds($WaitSeconds)
while ((Test-PortListening -TargetPort $Port) -and (Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 250
}

function Get-ActiveRunCount([int]$TargetPort) {
  try {
    $page = Invoke-WebRequest -Uri "http://127.0.0.1:$TargetPort/" -UseBasicParsing -TimeoutSec 3
    if ($page.Content -match 'name="pelican-token" content="([^"]+)"') {
      $token = $Matches[1]
      $boot = Invoke-RestMethod -Uri "http://127.0.0.1:$TargetPort/api/bootstrap" -Headers @{ 'x-pelican-token' = $token } -TimeoutSec 3
      return @($boot.runs | Where-Object { $_.status -in @('queued', 'running') }).Count
    }
  } catch { }
  return -1
}

if (Test-PortListening -TargetPort $Port) {
  $holder = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($holder) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($holder.OwningProcess)" -ErrorAction SilentlyContinue
    if ($proc -and $proc.Name -in @('magpie-bun.exe', 'bun.exe', 'node.exe') -and $proc.CommandLine -like '*magpie-pelican-bench*serve.mjs*') {
      $parentAlive = [bool](Get-Process -Id $proc.ParentProcessId -ErrorAction SilentlyContinue)
      $activeCount = Get-ActiveRunCount -TargetPort $Port
      if ($ForceStopStale -or ((-not $parentAlive) -and $activeCount -eq 0)) {
        Write-Warning "端口 $Port 仍被残留旧插件进程（PID=$($proc.ProcessId)，parentAlive=$parentAlive，activeRuns=$activeCount）占用，正在清理。"
        Stop-Process -Id $proc.ProcessId -Force
        $stopDeadline = (Get-Date).AddSeconds(5)
        while ((Test-PortListening -TargetPort $Port) -and (Get-Date) -lt $stopDeadline) { Start-Sleep -Milliseconds 200 }
      } elseif ($activeCount -gt 0) {
        throw "端口 $Port 的旧插件进程（PID=$($proc.ProcessId)）仍有 $activeCount 个运行中任务；请先停止任务或传入 -ForceStopStale。"
      } else {
        Write-Warning "端口 $Port 仍由 PID=$($proc.ProcessId) 占用（parentAlive=$parentAlive，activeRuns=$activeCount），未强制终止；如需清理请传入 -ForceStopStale。"
      }
    } else {
      Write-Warning "端口 $Port 在 ${WaitSeconds}s 内仍处于监听状态（PID=$($holder.OwningProcess)），继续尝试重新启用插件。"
    }
  }
}

& $magpie plugin on $resolvedSpec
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
  Write-Host "Model Lab plugin enabled ($resolvedSpec). Service starts lazily when opened in Magpie or may need a moment."
}
