# Copyright (c) 2026 iinukami and contributors.
# SPDX-License-Identifier: AGPL-3.0-only
# Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
# index.ts 以带 BOM 的临时副本运行本脚本。路径和命令都是数据，不替换脚本源码。
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$bom = New-Object System.Text.UTF8Encoding($true)
$resultFile = $PSCommandPath + '.result.jsonl'
$itemFile = $PSCommandPath + '.item.ps1'
# 5.1 的 ConvertFrom-Json 会把顶层数组作为单个对象送进管道。
$request = [IO.File]::ReadAllText($PSCommandPath + '.json', $utf8) | ConvertFrom-Json
$env:PATH = $request.binDir + ';' + $env:PATH
$initialEnv = [Environment]::GetEnvironmentVariables()
$initialDir = [Environment]::CurrentDirectory
$initialEncoding = [Console]::OutputEncoding

function Write-Result($item) {
  $line = '##HANDSITEM##' + ($item | ConvertTo-Json -Compress -Depth 4)
  [IO.File]::AppendAllText($resultFile, $line + "`n", $utf8)
}

function Limit-Text([string]$s, [int]$m) {
  if ($s.Length -le $m) { return $s }
  $h = [int]($m * 0.6)
  $t = [Math]::Min([int]($m * 0.3), $m - $h - 32)
  if ([char]::IsHighSurrogate($s[$h - 1])) { $h-- }
  if ([char]::IsLowSurrogate($s[$s.Length - $t])) { $t-- }
  return $s.Substring(0, $h) + "`n…… 中间省略 " + ($s.Length - $h - $t) + " 字符 ……`n" + $s.Substring($s.Length - $t)
}

# 调用独立脚本文件，让 PowerShell 自身处理 exit 表达式并在调用层设置 LASTEXITCODE。
$inner = @'
param($file, $directory, $prelude)
Set-Location -LiteralPath $directory -ErrorAction Stop
$ErrorActionPreference = 'Continue'
if ($prelude) {
  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  $OutputEncoding = [Text.Encoding]::UTF8
}
foreach ($name in 'Get-Content','Import-Csv','Out-File','Set-Content','Add-Content') {
  $PSDefaultParameterValues[$name + ':Encoding'] = 'utf8'
}
$global:LASTEXITCODE = $null
$global:__h_ok = $false
try {
  & $file
  $global:__h_ok = $?
} catch {
  Write-Error -ErrorRecord $_
}
'@

$stop = $false
$i = -1
foreach ($command in $request.commands) {
  $i++
  if ($stop) { Write-Result ([ordered]@{ i = $i; skipped = $true }); continue }
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $ps = [powershell]::Create()
  $code = 1
  $out = ''
  $err = ''
  try {
    [IO.File]::WriteAllText($itemFile, $command, $bom)
    $null = $ps.AddScript($inner).AddArgument($itemFile).AddArgument($request.cwd).AddArgument($request.prelude)
    $output = $ps.Invoke()
    $state = $ps.Runspace.SessionStateProxy
    $native = $state.GetVariable('LASTEXITCODE')
    $errors = @($ps.Streams.Error | ForEach-Object { $_.ToString() })
    $info = @($ps.Streams.Information | ForEach-Object { [string]$_.MessageData })
    $out = ($output | Out-String -Width 400).TrimEnd("`r", "`n")
    if ($info.Count) { $out = (@($out, ($info -join "`n")) | Where-Object { $_ }) -join "`n" }
    $err = $errors -join "`n"
    if ($null -ne $native -and [int]$native -ne 0) { $code = [int]$native }
    elseif ($state.GetVariable('__h_ok') -eq $true -and !$errors.Count -and $ps.InvocationStateInfo.State -eq 'Completed') { $code = 0 }
  } catch {
    $err = $_.Exception.Message
    $code = 1
  } finally {
    $ps.Dispose()
    # 环境变量和 .NET 的当前目录属于进程。恢复失败时终止整批，不能带着污染继续。
    [Environment]::CurrentDirectory = $initialDir
    [Console]::OutputEncoding = $initialEncoding
    $current = [Environment]::GetEnvironmentVariables()
    foreach ($key in $current.Keys) {
      if (!$initialEnv.Contains($key)) { [Environment]::SetEnvironmentVariable($key, $null) }
    }
    foreach ($key in $initialEnv.Keys) {
      if ($current[$key] -cne $initialEnv[$key]) { [Environment]::SetEnvironmentVariable($key, $initialEnv[$key]) }
    }
  }
  Write-Result ([ordered]@{
    i = $i
    code = $code
    ok = ($code -eq 0)
    ms = $timer.ElapsedMilliseconds
    out = (Limit-Text $out $request.max)
    err = (Limit-Text $err ([int]($request.max / 3)))
  })
  $stop = $request.stopOnError -and $code -ne 0
}
