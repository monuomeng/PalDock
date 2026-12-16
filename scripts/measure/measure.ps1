<#
一次性副本的耗时和磁盘（measure.sh 的 Windows 版，2026-12-16 第二版，开发线程）。
文件存成带 BOM 的 UTF-8：Windows PowerShell 5.1 没有 BOM 时按本地代码页读，中文会乱。
先在 GitHub 的 Windows 机器上跑（.github/workflows/measure-copy.yml），跑通之前不要在任何人的电脑上用。

做什么：
  1. 金丝雀：在 -Out 下造一个目标目录和指向它的链接（Windows 上是 junction），分别用 rmdir /s /q、
     git worktree remove --force、Node fs.rmSync、Remove-Item -Recurse 删掉装链接的目录，记下目标还在不在。
  2. 把源目录「认链接地」复制到 -Out\src（指到源目录里面的链接改指到 src；用 linkcopy.mjs），
     然后自查：src 里没有任何链接指到源目录，有就停。
  3. 在 src 里造「改过的已跟踪文件、未跟踪文件、被忽略的 .env（假内容）」，之后各种做法都只对 src 做。
  4. 按 -Methods 量每种做法的耗时、大小、删除耗时、带进了什么、链接指向。
源目录一个文件都不改，不往它的 .git 里写；所有写入和删除都只在 -Out 下面。删除一律先删链接本身再删其余
（linkcopy.mjs remove），不用 Remove-Item -Recurse、rmdir /s、git worktree remove --force 删带链接的目录
（金丝雀那一步除外：它就是要看这几种删法会不会顺着链接删掉目标，目标也在 -Out 下面）。
不装依赖（不跑 pnpm install）。

用法（Windows PowerShell 5.1 或 PowerShell 7）：
  powershell -NoProfile -ExecutionPolicy Bypass -File measure.ps1 -Source <仓库> -Out <空目录> [-Rounds 1]
    [-Methods wt_detach,wt_snapshot,clone_local] [-ExcludeDirs release] [-Keep]
  -Methods 可选：wt_detach、wt_snapshot（A2 + 认链接地复制所有 node_modules）、clone_local，
           整份复制的 copy_all、copy_no_nm、node_cp 默认不跑，要写名字才跑。
要求：git、node 在 PATH 里；linkcopy.mjs 和本脚本在同一个目录；源目录是普通 git 仓库（.git 是目录）。
结果写到 <Out>\results.json 和 results.txt；不加 -Keep 时结束后删掉 src 和金丝雀，只留结果。
#>
param(
  [Parameter(Mandatory = $true)][string]$Source,
  [string]$Out = (Join-Path ([IO.Path]::GetTempPath()) ("pd-measure-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))),
  [int]$Rounds = 1,
  [string[]]$Methods = @('wt_detach', 'wt_snapshot', 'clone_local'),
  [string[]]$ExcludeDirs = @('release'),
  [switch]$Keep
)
$ErrorActionPreference = 'Stop'
$onWindows = ($PSVersionTable.PSEdition -eq 'Desktop') -or $IsWindows
$allMethods = @('wt_detach', 'wt_snapshot', 'clone_local', 'copy_all', 'copy_no_nm', 'node_cp')
$fullCopies = @('copy_all', 'copy_no_nm', 'node_cp')
# 逗号写在一个参数里时（-Methods a,b 经 -File 传进来是一个字符串）也认
$Methods = @($Methods | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$ExcludeDirs = @($ExcludeDirs | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$linkcopy = Join-Path $PSScriptRoot 'linkcopy.mjs'

function Fail($msg) { Write-Host "停止：$msg"; exit 2 }
foreach ($m in $Methods) { if ($allMethods -notcontains $m) { Fail "不认识的做法 $m（可选：$($allMethods -join '、')）" } }
if (-not (Test-Path -LiteralPath $linkcopy)) { Fail "找不到 $linkcopy" }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'node 不在 PATH 里' }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail 'git 不在 PATH 里' }
if (-not (Test-Path -LiteralPath (Join-Path $Source '.git') -PathType Container)) { Fail "$Source 不是普通 git 仓库（.git 不是目录；worktree 复制出来会写进别人的 .git，不支持）" }
$Source = (Resolve-Path -LiteralPath $Source).Path.TrimEnd('\', '/')

# 完整路径；不要求存在
function FullPath([string]$p) { return [IO.Path]::GetFullPath($p).TrimEnd('\', '/') }
# child 是不是 parent 本身或在它下面：比较时带上分隔符，D:\pd-measure2 不算在 D:\pd-measure 下面
function IsUnder([string]$parent, [string]$child) {
  $cmp = if ($onWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
  $p = (FullPath $parent) + [IO.Path]::DirectorySeparatorChar
  $c = (FullPath $child) + [IO.Path]::DirectorySeparatorChar
  return $c.StartsWith($p, $cmp)
}
$Out = FullPath $Out
if ((IsUnder $Source $Out) -or (IsUnder $Out $Source)) { Fail "-Out 和源目录不能互相包含：$Out / $Source" }
if (Test-Path -LiteralPath $Out) { if ((Get-ChildItem -LiteralPath $Out -Force | Measure-Object).Count -gt 0) { Fail "$Out 已存在且不是空的" } }

function Invoke-LinkCopy([string[]]$nodeArgs) {
  # 名字不能叫 Node：PowerShell 不分大小写，函数里的 & node 会调回自己
  $ErrorActionPreference = 'Continue'
  $text = (& node $linkcopy @nodeArgs 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) { throw "linkcopy $($nodeArgs -join ' ') 失败：$text" }
  return $text | ConvertFrom-Json
}

function Invoke-Git([string]$dir, [string[]]$gitArgs, [string]$indexFile = '') {
  # 名字不能叫 Git：PowerShell 不分大小写，函数里的 & git 会调回自己
  # git 往 stderr 写进度；5.1 里 Stop 会把它当错误，这里只看退出码
  $ErrorActionPreference = 'Continue'
  if ($indexFile) { $env:GIT_INDEX_FILE = $indexFile }
  try {
    $output = & git -C $dir @gitArgs 2>&1
    if ($LASTEXITCODE -ne 0) { throw "git $($gitArgs -join ' ') 失败：$output" }
    return ($output | Out-String).Trim()
  } finally {
    if ($indexFile) { Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue }
  }
}

# 空间：源目录（不算 -ExcludeDirs）大小 × 倍数；src 一份 + 副本 + 余量，有整份复制的做法再加一份
$sourceSize = 0
foreach ($item in (Get-ChildItem -LiteralPath $Source -Force)) {
  if ($ExcludeDirs -contains $item.Name) { continue }
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
  $sourceSize += if ($item.PSIsContainer) { (Invoke-LinkCopy @('size', $item.FullName)).bytes } else { $item.Length }
}
$factor = 2.5 + $(if (@($Methods | Where-Object { $fullCopies -contains $_ }).Count -gt 0) { 1 } else { 0 })
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$free = ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($Out))).AvailableFreeSpace
Write-Host ("源：$Source（{0:N0} MB，不含 $($ExcludeDirs -join ',')）  输出：$Out  可用 {1:N0} MB" -f ($sourceSize / 1MB), ($free / 1MB))
if ($free -lt $sourceSize * $factor) { Fail ("空间不够：要约 {0:N0} MB（源 × $factor），只有 {1:N0} MB" -f ($sourceSize * $factor / 1MB), ($free / 1MB)) }

# 只删 -Out 下面的目录（不含 -Out 本身）：先删链接本身，再删其余
function Remove-Under([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return }
  $full = FullPath $path
  if (-not (IsUnder $Out $full) -or $full -eq $Out) { Fail "拒绝删除 -Out 以外的路径：$full" }
  Invoke-LinkCopy @('remove', $full) | Out-Null
}

function Time([scriptblock]$block) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  & $block
  $sw.Stop()
  return [Math]::Round($sw.Elapsed.TotalSeconds, 2)
}

function New-Link([string]$at, [string]$target) {
  $type = if ($onWindows) { 'Junction' } else { 'SymbolicLink' }
  New-Item -ItemType $type -Path $at -Target $target | Out-Null
}

# ---- 1. 金丝雀：各种删法会不会顺着链接删掉目标 ----
$canaryDir = Join-Path $Out 'canary'
$canary = New-Object System.Collections.ArrayList
New-Item -ItemType Directory -Force -Path $canaryDir | Out-Null
$repo = Join-Path $canaryDir 'repo'
Invoke-Git $canaryDir @('init', '-q', $repo) | Out-Null
Set-Content -LiteralPath (Join-Path $repo 'a.txt') -Value 'a'
Invoke-Git $repo @('add', 'a.txt') | Out-Null
Invoke-Git $repo @('-c', 'user.name=measure', '-c', 'user.email=measure@example.invalid', 'commit', '-q', '-m', 'canary') | Out-Null
$deleters = [ordered]@{
  rmdir_s_q             = { param($d) & cmd /c rmdir /s /q "`"$d`"" 2>&1 | Out-Null }
  worktree_remove_force = { param($d) Invoke-Git $repo @('worktree', 'remove', '--force', $d) | Out-Null }
  node_rmsync           = { param($d) Invoke-LinkCopy @('rmsync', $d) | Out-Null }
  remove_item_recurse   = { param($d) Remove-Item -LiteralPath $d -Recurse -Force }
}
foreach ($name in $deleters.Keys) {
  if ($name -eq 'rmdir_s_q' -and -not $onWindows) { continue }
  $target = Join-Path $canaryDir "target-$name"
  New-Item -ItemType Directory -Force -Path $target | Out-Null
  Set-Content -LiteralPath (Join-Path $target 'keep.txt') -Value 'keep'
  $holder = Join-Path $canaryDir "holder-$name"
  if ($name -eq 'worktree_remove_force') { Invoke-Git $repo @('worktree', 'add', '-q', '--detach', $holder) | Out-Null }
  else { New-Item -ItemType Directory -Force -Path $holder | Out-Null }
  New-Link (Join-Path $holder 'link') $target
  $err = $null
  try { & $deleters[$name] $holder } catch { $err = "$_" }
  $row = [ordered]@{
    deleter       = $name
    targetSurvive = Test-Path -LiteralPath (Join-Path $target 'keep.txt')
    holderGone    = -not (Test-Path -LiteralPath $holder)
    error         = $err
  }
  $canary.Add($row) | Out-Null
  Write-Host ("金丝雀 {0,-22} 目标还在={1}  装链接的目录删掉了={2}  {3}" -f $name, $row.targetSurvive, $row.holderGone, $err)
  if (Test-Path -LiteralPath $holder) { Remove-Under $holder }
}
Invoke-Git $repo @('worktree', 'prune') | Out-Null

# ---- 2. 认链接地复制源目录到 src，并自查 ----
$src = Join-Path $Out 'src'
$results = New-Object System.Collections.ArrayList
$copyArgs = @('copy', $Source, $src)
if ($ExcludeDirs.Count -gt 0) { $copyArgs += @('--exclude', ($ExcludeDirs -join ',')) }
$script:firstStats = $null
$first = Time { $script:firstStats = Invoke-LinkCopy $copyArgs }
$srcLinks = Invoke-LinkCopy @('links', $src, $Source)
if ($srcLinks.intoForbidden -gt 0) { Fail "src 里有 $($srcLinks.intoForbidden) 个链接指到源目录，不往下做" }
$results.Add([ordered]@{ method = 'copy_source_first'; round = 0; seconds = $first; sizeMB = (Invoke-LinkCopy @('size', $src)).mb; removeSeconds = $null; links = $srcLinks; copy = $script:firstStats; note = '从源目录第一次认链接地整份复制，缓存最冷的一次' }) | Out-Null

# ---- 3. 在 src 里造脏状态 ----
Add-Content -LiteralPath (Join-Path $src 'README.md') -Value 'ISO_MARK'
Set-Content -LiteralPath (Join-Path $src 'iso-untracked.txt') -Value 'hi'
Set-Content -LiteralPath (Join-Path $src '.env') -Value 'SECRET_TOKEN=fake-not-real'
Write-Host "src 的状态：`n$(Invoke-Git $src @('status', '--short'))"
$nmDirs = @((Invoke-LinkCopy @('nm', $src)).dirs | ForEach-Object { $_.Substring($src.Length + 1) })
Write-Host "src 里的 node_modules 目录：$($nmDirs.Count) 个"

# 副本里带进了什么
function Contents([string]$d) {
  $readme = Join-Path $d 'README.md'
  return [ordered]@{
    modified     = [bool]((Test-Path -LiteralPath $readme) -and (Select-String -LiteralPath $readme -Pattern 'ISO_MARK' -SimpleMatch -Quiet))
    untracked    = Test-Path -LiteralPath (Join-Path $d 'iso-untracked.txt')
    env          = Test-Path -LiteralPath (Join-Path $d '.env')
    node_modules = @($nmDirs | Where-Object { Test-Path -LiteralPath (Join-Path $d $_) }).Count
  }
}

# 量完一个副本：大小、内容、链接（指到源目录就停），然后先删链接再删其余
function Measure-Copy([string]$name, [int]$round, [double]$seconds, [string]$d, [string]$note, [bool]$worktree) {
  $toSource = Invoke-LinkCopy @('links', $d, $Source)
  if ($toSource.intoForbidden -gt 0) { Fail "$name 的副本里有链接指到源目录，不往下做；副本留在 $d" }
  $row = [ordered]@{ method = $name; round = $round; seconds = $seconds; sizeMB = (Invoke-LinkCopy @('size', $d)).mb; contents = (Contents $d); links = (Invoke-LinkCopy @('links', $d, $src)); note = $note }
  $row.removeSeconds = Time {
    Remove-Under $d
    if ($worktree) { Invoke-Git $src @('worktree', 'prune') | Out-Null }
  }
  $results.Add($row) | Out-Null
}

# ---- 4. 各种做法 ----
for ($round = 1; $round -le $Rounds; $round++) {
  Write-Host "== 第 $round 轮"
  if ($Methods -contains 'wt_detach') {
    # A：worktree，只有跟踪的文件
    $d = Join-Path $Out 'wt_detach'
    $s = Time { Invoke-Git $src @('worktree', 'add', '--detach', $d, 'HEAD') | Out-Null }
    Measure-Copy 'wt_detach' $round $s $d '删除 = 先删链接再删其余 + git worktree prune' $true
  }
  if ($Methods -contains 'wt_snapshot') {
    # A2：快照树（临时 index，git add -A + write-tree）→ worktree → read-tree，再认链接地复制所有 node_modules
    $d = Join-Path $Out 'wt_snapshot'
    $idx = Join-Path $Out ("index-" + [Guid]::NewGuid().ToString('N'))
    $snap = Time {
      Copy-Item -LiteralPath (Join-Path (Join-Path $src '.git') 'index') -Destination $idx
      Invoke-Git $src @('add', '-A') $idx | Out-Null
      $script:tree = Invoke-Git $src @('write-tree') $idx
    }
    Remove-Item -LiteralPath $idx -Force
    $s = Time {
      Invoke-Git $src @('worktree', 'add', '--detach', $d, 'HEAD') | Out-Null
      Invoke-Git $d @('read-tree', '-u', '--reset', $script:tree) | Out-Null
      Invoke-Git $d @('reset', '-q') | Out-Null
    }
    $note = "快照 $snap s（不含在 seconds 里）"
    if ($nmDirs.Count -gt 0) {
      $script:nmStats = $null
      $cpy = Time { $script:nmStats = Invoke-LinkCopy @('copy', $src, $d, '--only', ($nmDirs -join ',')) }
      $note += "；认链接地复制 $($nmDirs.Count) 个 node_modules $cpy s（链接 $($script:nmStats.links)，改指 $($script:nmStats.relinked)，指外面保留 $($script:nmStats.outsideKept)）"
    }
    Measure-Copy 'wt_snapshot' $round $s $d $note $true
  }
  if ($Methods -contains 'clone_local') {
    $d = Join-Path $Out 'clone_local'
    $s = Time { Invoke-Git $Out @('clone', '-q', '--local', $src, $d) | Out-Null }
    Measure-Copy 'clone_local' $round $s $d '对象是硬链接，sizeMB 按整份算' $false
  }
  if ($Methods -contains 'copy_all') {
    $d = Join-Path $Out 'copy_all'
    $s = Time { Invoke-LinkCopy @('copy', $src, $d) | Out-Null }
    Measure-Copy 'copy_all' $round $s $d '认链接地整份复制（逐项）' $false
  }
  if ($Methods -contains 'copy_no_nm') {
    $d = Join-Path $Out 'copy_no_nm'
    $s = Time { Invoke-LinkCopy @('copy', $src, $d, '--skip-name', 'node_modules') | Out-Null }
    Measure-Copy 'copy_no_nm' $round $s $d '认链接地整份复制，跳过所有 node_modules' $false
  }
  if ($Methods -contains 'node_cp') {
    $d = Join-Path $Out 'node_cp'
    $s = Time { Invoke-LinkCopy @('nodecp', $src, $d) | Out-Null }
    Measure-Copy 'node_cp' $round $s $d 'Node fs.cpSync 整份复制再改指链接' $false
  }
}

$info = [ordered]@{
  when     = (Get-Date).ToString('s')
  ps       = $PSVersionTable.PSVersion.ToString()
  os       = [Environment]::OSVersion.VersionString
  git      = (& git --version)
  node     = (& node --version)
  source   = $Source
  methods  = $Methods
  defender = $null
  canary   = $canary
  results  = $results
}
if ($onWindows) {
  try { $mp = Get-MpComputerStatus; $info.defender = "实时保护 $($mp.RealTimeProtectionEnabled)" } catch { $info.defender = '读不到 Defender 状态' }
}
Set-Content -LiteralPath (Join-Path $Out 'results.json') -Value ($info | ConvertTo-Json -Depth 6) -Encoding UTF8
$lines = @($canary | ForEach-Object { "金丝雀 {0,-22} 目标还在={1} 装链接的目录删掉了={2} {3}" -f $_.deleter, $_.targetSurvive, $_.holderGone, $_.error })
$lines += $results | ForEach-Object {
  $c = $_.contents
  $cs = if ($c) { "modified=$($c.modified) untracked=$($c.untracked) env=$($c.env) node_modules=$($c.node_modules)" } else { '' }
  "{0,-18} 第{1}轮 {2,7} s  {3,9} MB  删除 {4,6} s  链接 {5}/绝对 {6}/指到外面 {7}/指到src {8}  {9}  {10}" -f $_.method, $_.round, $_.seconds, $_.sizeMB, $_.removeSeconds, $_.links.links, $_.links.absolute, $_.links.outside, $_.links.intoForbidden, $cs, $_.note
}
Set-Content -LiteralPath (Join-Path $Out 'results.txt') -Value $lines -Encoding UTF8
$lines | ForEach-Object { Write-Host $_ }

if (-not $Keep) {
  Remove-Under $src
  Remove-Under $canaryDir
  Write-Host "已删除 src 和金丝雀，结果留在 $Out"
}
