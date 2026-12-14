[CmdletBinding()]
param(
  [switch]$NoTest,
  [switch]$NoReload,
  [string]$UpstreamRemote = "upstream",
  [string]$UpstreamBranch = "main"
)

$ErrorActionPreference = "Stop"

function Resolve-Bun {
  $cmd = Get-Command bun -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    (Join-Path $HOME ".bun\bin\bun.exe"),
    (Join-Path $HOME ".cache\magpie\bun\bun.exe")
  )
  foreach ($candidate in $candidates) {
    if (Test-Path $candidate) { return $candidate }
  }
  $found = Get-ChildItem (Join-Path $HOME ".cache\magpie") -Recurse -Filter "bun.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { return $found.FullName }
  return $null
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

$dirty = git -C $repoRoot status --porcelain
if ($LASTEXITCODE -ne 0) { throw "无法读取 Git 状态。" }
if ($dirty) {
  Write-Error "工作区存在未提交改动，请先提交或暂存后再同步上游：`n$($dirty -join "`n")"
  exit 1
}

Write-Host "Fetching $UpstreamRemote..."
git -C $repoRoot fetch $UpstreamRemote --tags
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$targetRef = "$UpstreamRemote/$UpstreamBranch"
$countsRaw = (git -C $repoRoot rev-list --left-right --count "HEAD...$targetRef").Trim()
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$parts = $countsRaw -split '\s+'
$ahead = [int]$parts[0]
$behind = [int]$parts[1]

if ($behind -eq 0) {
  Write-Host "已是最新：当前分支领先 $targetRef $ahead 个提交，无上游新更新。"
  exit 0
}

$beforeHead = (git -C $repoRoot rev-parse --short HEAD).Trim()
Write-Host "发现上游 $targetRef 有 $behind 个新提交（本地领先 $ahead 个），开始基于 $targetRef 变基..."

git -C $repoRoot rebase $targetRef
if ($LASTEXITCODE -ne 0) {
  $conflicts = git -C $repoRoot diff --name-only --diff-filter=U
  git -C $repoRoot rebase --abort 2>$null
  Write-Error ("变基到 $targetRef 发生冲突，已自动回滚到 $beforeHead（工作区保持干净）。`n冲突文件：`n" + (($conflicts | ForEach-Object { "  - $_" }) -join "`n"))
  exit 1
}

$afterHead = (git -C $repoRoot rev-parse --short HEAD).Trim()
Write-Host "上游同步完成：$beforeHead -> $afterHead"

if (-not $NoTest) {
  Write-Host "Running test suite..."
  if ($env:TEMP -and (Test-Path $env:TEMP)) {
    $resolvedTemp = (Get-Item -LiteralPath $env:TEMP).FullName
    $env:TEMP = $resolvedTemp
    $env:TMP = $resolvedTemp
  }
  $testFiles = (Get-ChildItem (Join-Path $repoRoot "tests") -Filter "*.test.mjs" | Sort-Object Name).FullName
  & node --test --test-concurrency=1 @testFiles
  if ($LASTEXITCODE -ne 0) {
    Write-Error "测试未通过（退出码 $LASTEXITCODE），已跳过自动重载插件。当前新 HEAD：$afterHead（原 HEAD：$beforeHead）。"
    exit $LASTEXITCODE
  }
  $bun = Resolve-Bun
  if ($bun) {
    Write-Host "Running static check with $bun..."
    & $bun (Join-Path $repoRoot "tools\check-static.mjs")
    if ($LASTEXITCODE -ne 0) {
      Write-Error "静态检查未通过（退出码 $LASTEXITCODE），已跳过自动重载插件。"
      exit $LASTEXITCODE
    }
  } else {
    Write-Host "未检测到 bun，跳过 tools/check-static.mjs（Node 测试已全部通过）。"
  }
}

if (-not $NoReload) {
  & (Join-Path $PSScriptRoot "reload-local.ps1")
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
