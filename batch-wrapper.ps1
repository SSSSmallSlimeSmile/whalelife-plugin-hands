# hands 批处理包装：每条命令在自己的 runspace 里跑（exit 只结束它自己）。
# index.ts 的 runShellBatch 在运行时把下面几个占位符换掉：
#   __PRELUDE__ / __PER_ITEM_MAX__ / __ITEMS_FILE__ / __RESULT_FILE__ / __BIN_DIR__
$ErrorActionPreference = 'Continue'
$__prelude = @'
__PRELUDE__
'@
$__max = [int]__PER_ITEM_MAX__
$__itemsFile = '__ITEMS_FILE__'
$__resultFile = '__RESULT_FILE__'
$__binDir = '__BIN_DIR__'
$__stopOnError = __STOP_ON_ERROR__
$env:PATH = $__binDir + ';' + $env:PATH
$__utf8 = New-Object System.Text.UTF8Encoding($false)

try { if (Test-Path -LiteralPath $__resultFile) { Remove-Item -LiteralPath $__resultFile -Force } } catch { }

function __handsEmit($obj) {
  $line = '##HANDSITEM##' + ($obj | ConvertTo-Json -Compress -Depth 4)
  [System.IO.File]::AppendAllText($__resultFile, $line + "`n", $__utf8)
}

function __handsCut([string]$s, [int]$m) {
  if ($null -eq $s) { return '' }
  if ($s.Length -le $m) { return $s }
  $h = [int]($m * 0.6); $t = [int]($m * 0.3)
  return $s.Substring(0, $h) + "`n…… 中间省略 " + ($s.Length - $h - $t) + ' 字符 ……' + "`n" + $s.Substring($s.Length - $t)
}

try {
  $__json = [System.IO.File]::ReadAllText($__itemsFile, $__utf8)
  $__list = @($__json | ConvertFrom-Json)
} catch {
  __handsEmit ([ordered]@{ i = -1; error = ('读 items.json 失败：' + $_.Exception.Message) })
  exit 0
}

# 每条命令都在自己的 runspace 里跑：exit 只结束它自己；语法错误用 scriptblock::Create 兜住。
$__inner = @'
param($t)
$ErrorActionPreference = 'Continue'
$PSDefaultParameterValues['Get-Content:Encoding'] = 'utf8'
$PSDefaultParameterValues['Import-Csv:Encoding'] = 'utf8'
$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'
$PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'
$PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'
$global:LASTEXITCODE = $null
$global:__h_ok = $null
$global:__h_done = $false
$global:__h_ex = $null
try {
  $sb = [scriptblock]::Create([string]$t)
} catch {
  $global:__h_ok = $false
  $global:__h_ex = $_.Exception.Message
  $global:__h_done = $true
  return
}
try {
  & $sb
  $global:__h_ok = $?
  $global:__h_done = $true
} catch {
  $global:__h_ok = $false
  $global:__h_ex = $_.Exception.Message
  $global:__h_done = $true
}
'@

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$__i = -1
$__stop = 0
foreach ($__raw in $__list) {
  $__i++
  if ($__stopOnError -eq 1 -and $__stop -eq 1) { __handsEmit ([ordered]@{ i = $__i; skipped = $true }); continue }
  $__text = [string]$__raw
  $__body = $__text
  if ($__prelude.Trim().Length -gt 0) { $__body = $__prelude + "`n" + $__text }
  $__ps = [powershell]::Create()
  $null = $__ps.AddScript($__inner).AddArgument($__body)
  $__t0 = $sw.ElapsedMilliseconds
  $__rawOut = $null
  $__invokeErr = ''
  try { $__rawOut = $__ps.Invoke() } catch { $__invokeErr = [string]$_.Exception.Message }
  $__state = $__ps.InvocationStateInfo.State.ToString()
  $__reason = ''
  if ($__ps.InvocationStateInfo.Reason) { $__reason = [string]$__ps.InvocationStateInfo.Reason.Message }
  $__okv = $null; $__lc = $null; $__donev = $null; $__exv = $null
  try {
    $__okv = $__ps.Runspace.SessionStateProxy.GetVariable('__h_ok')
    $__lc = $__ps.Runspace.SessionStateProxy.GetVariable('LASTEXITCODE')
    $__donev = $__ps.Runspace.SessionStateProxy.GetVariable('__h_done')
    $__exv = $__ps.Runspace.SessionStateProxy.GetVariable('__h_ex')
  } catch { }
  $__errs = @($__ps.Streams.Error | ForEach-Object { $_.ToString() })
  $__infos = @($__ps.Streams.Information | ForEach-Object { [string]$_.MessageData })
  $__txt = ''
  if ($null -ne $__rawOut) { $__txt = ($__rawOut | Out-String -Width 400).TrimEnd("`r", "`n") }
  if ($__infos.Count -gt 0) {
    $__itxt = ($__infos -join "`n").TrimEnd("`r", "`n")
    if ($__txt) { $__txt = $__txt + "`n" + $__itxt } else { $__txt = $__itxt }
  }
  $__hadErr = ($__errs.Count -gt 0)
  try { $__ps.Dispose() } catch { }

  $__exited = ($__donev -eq $false)
  $__code = $null
  if (-not $__exited) {
    if ($null -ne $__lc -and [int]$__lc -ne 0) { $__code = [int]$__lc }
    elseif ($__okv -eq $true) { $__code = 0 }
    else { $__code = 1 }
  }
  $__errText = ($__errs -join "`n")
  if ($__invokeErr) { if ($__errText) { $__errText += "`n" }; $__errText += $__invokeErr }
  if ($__exv) { if ($__errText) { $__errText += "`n" }; $__errText += [string]$__exv }

  $__item = [ordered]@{
    i = $__i
    code = $__code
    ok = $__okv
    exited = $__exited
    state = $__state
    ms = [int]($sw.ElapsedMilliseconds - $__t0)
    had_errors = $__hadErr
    out = (__handsCut $__txt $__max)
    err = (__handsCut $__errText ([int]($__max / 3)))
  }
  if ($__reason) { $__item.reason = $__reason }
  __handsEmit $__item
  if ($__stopOnError -eq 1) {
    $__failedFlag = $true
    if ($__okv -eq $true -and ($null -eq $__code -or $__code -eq 0)) { $__failedFlag = $false }
    if ($__failedFlag) { $__stop = 1 }
  }
}
