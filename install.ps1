#Requires -Version 5.1
<#
.SYNOPSIS
  Install dsh-chat-bookmarks into a DeepSeek Harness profile.

.DESCRIPTION
  Installs the packaged plugin through DSH's own `dsh plugin add` path, then
  appends the bundle name to dsh.profile.bundles. The profile package.json is
  backed up first. DSH must be restarted afterwards to load Host code.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Profile desktop
#>
[CmdletBinding()]
param(
  [string]$Profile = 'desktop',
  [string]$DshHome = '',
  [string]$DshCmd = '',
  [switch]$NoRestartPrompt
)

$ErrorActionPreference = 'Stop'
$packageName = 'dsh-chat-bookmarks'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }

if ([string]::IsNullOrWhiteSpace($DshHome)) {
  $DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
}

$profileDir = Join-Path $DshHome "profiles\$Profile"
$manifestPath = Join-Path $profileDir 'package.json'
if (-not (Test-Path -LiteralPath $manifestPath)) {
  throw "找不到 DSH profile：$manifestPath。请确认 DSH 已启动过，且 -Profile 名称正确。"
}

if ([string]::IsNullOrWhiteSpace($DshCmd)) {
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'),
    (Join-Path $env:PROGRAMFILES 'DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd')
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) { $DshCmd = $candidate; break }
  }
  if ([string]::IsNullOrWhiteSpace($DshCmd)) {
    $found = Get-Command dsh -ErrorAction SilentlyContinue
    if ($found) { $DshCmd = $found.Source }
  }
}
if ([string]::IsNullOrWhiteSpace($DshCmd) -or -not (Test-Path -LiteralPath $DshCmd)) {
  throw '找不到 dsh 命令。请用 -DshCmd 指定 dsh.cmd 的完整路径。'
}

$tarball = Get-ChildItem -LiteralPath $here -Filter "$packageName-*.tgz" -File -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 1

# Stage the package under DSH's own directory. A `file:` tarball dependency in
# the profile then keeps working even if the source checkout is moved later.
$sourceRoot = Join-Path $DshHome 'plugin-sources'
New-Item -ItemType Directory -Path $sourceRoot -Force | Out-Null
if ($tarball) {
  $source = Join-Path $sourceRoot $tarball.Name
  Copy-Item -LiteralPath $tarball.FullName -Destination $source -Force
} else {
  $source = $here
}

$running = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue
if ($running) {
  Write-Host '提示：DeepSeek Harness 正在运行。安装文件可以写入，但 Host 端插件需要重启后才会加载。' -ForegroundColor Yellow
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = "$manifestPath.bak-$packageName-$stamp"
Copy-Item -LiteralPath $manifestPath -Destination $backup -Force
$lockPath = Join-Path $profileDir 'pnpm-lock.yaml'
$lockBackup = $null
if (Test-Path -LiteralPath $lockPath) {
  $lockBackup = "$lockPath.bak-$packageName-$stamp"
  Copy-Item -LiteralPath $lockPath -Destination $lockBackup -Force
}

Write-Host "安装 $packageName 到 profile '$Profile' ..." -ForegroundColor Cyan
Write-Host "  profile: $profileDir"
Write-Host "  source : $source"

try {
  & $DshCmd plugin --profile $Profile add $source
  if ($LASTEXITCODE -ne 0) { throw "dsh plugin add 返回退出码 $LASTEXITCODE" }
} catch {
  Copy-Item -LiteralPath $backup -Destination $manifestPath -Force
  if ($lockBackup -and (Test-Path -LiteralPath $lockBackup)) {
    Copy-Item -LiteralPath $lockBackup -Destination $lockPath -Force
  }
  throw "安装失败，已恢复 profile 的 package.json。原始错误：$($_.Exception.Message)"
}

# Add the bundle layer without touching the other bundle selections.
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($null -eq $manifest.dsh -or $null -eq $manifest.dsh.profile) {
  throw "profile 的 package.json 缺少 dsh.profile 配置；已保留安装，请手动检查。备份：$backup"
}
$bundles = @($manifest.dsh.profile.bundles)
if ($bundles -notcontains $packageName) {
  $manifest.dsh.profile.bundles = @($bundles + $packageName)
  $json = $manifest | ConvertTo-Json -Depth 100
  [System.IO.File]::WriteAllText($manifestPath, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "已把 $packageName 加入 dsh.profile.bundles。" -ForegroundColor Green
} else {
  Write-Host "$packageName 已在 dsh.profile.bundles 中。" -ForegroundColor Green
}

$installedManifest = Join-Path $profileDir "node_modules\$packageName\package.json"
if (-not (Test-Path -LiteralPath $installedManifest)) {
  Write-Warning "安装完成但未找到 $installedManifest。若 DSH 启动后看不到插件，请检查 pnpm 安装输出。"
}

Write-Host ''
Write-Host '安装完成。' -ForegroundColor Green
Write-Host "请完全退出并重新打开 DeepSeek Harness，然后进入任意对话，点击右上角“开启书签”。"
Write-Host "profile 备份：$backup"
if (-not $NoRestartPrompt) {
  Write-Host '（本脚本不会自动重启 DSH，避免中断正在运行的对话。）'
}
