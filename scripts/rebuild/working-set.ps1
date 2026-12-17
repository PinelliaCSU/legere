# Observe only the process launched by desktop.mjs and its WebView2 children.
# Sum of working sets can double-count shared DLLs and mapped pages.
param(
    [Parameter(Mandatory)][int]$AppProcessId,
    [ValidateRange(120,900)][int]$Seconds = 120,
    [switch]$Detailed
)
$ErrorActionPreference = 'Stop'
$app = Get-Process -Id $AppProcessId
$children = @()
$pending = @($AppProcessId)
for ($level = 0; $level -lt 4 -and $pending.Count; $level++) {
    $filter = ($pending | ForEach-Object { "ParentProcessId = $_" }) -join ' OR '
    $pending = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'msedgewebview2.exe' AND ($filter)" -Property ProcessId |
        ForEach-Object { [int]$_.ProcessId })
    foreach ($processId in $pending) {
        $child = Get-Process -Id $processId -ErrorAction SilentlyContinue
        if ($child) { $children += $child }
    }
}
if (!$children.Count) { throw 'Expected WebView2 children' }
$roles = @{}
if ($Detailed) {
    # Only query processes already attributed to this test. Never emit a
    # command line, a path or a browser PID.
    foreach ($child in $children) {
        $row = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($child.Id) AND Name = 'msedgewebview2.exe'" -Property CommandLine
        if ($row.CommandLine -match '--type=(renderer|gpu-process)\b') { $roles[$child.Id] = $Matches[1] }
    }
}
$timer = [Diagnostics.Stopwatch]::StartNew()
while (!$app.HasExited -and $timer.Elapsed.TotalSeconds -lt $Seconds) {
    $app.Refresh()
    $webview = 0L
    $committed = $renderer = $gpu = 0L
    $count = 0
    foreach ($child in $children) {
        if ($child.HasExited) { continue }
        $child.Refresh()
        $webview += $child.WorkingSet64
        if ($Detailed) {
            $committed += $child.PrivateMemorySize64
            if ($roles[$child.Id] -eq 'renderer') { $renderer += $child.PrivateMemorySize64 }
            if ($roles[$child.Id] -eq 'gpu-process') { $gpu += $child.PrivateMemorySize64 }
        }
        $count++
    }
    $line = '{0},{1},{2},{3}' -f $timer.ElapsedMilliseconds,$app.WorkingSet64,$webview,$count
    if ($Detailed) { $line += ',{0},{1},{2},{3}' -f $app.PrivateMemorySize64,$committed,$renderer,$gpu }
    [Console]::WriteLine($line)
    Start-Sleep -Milliseconds 100
}
