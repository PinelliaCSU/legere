# Observe only the UIA subtree of this fixture's verified top-level window.
# No keyboard focus changes, speech, global searches or clipboard access.
$ErrorActionPreference = 'Stop'
$hwnd = & (Join-Path $PSScriptRoot 'close-window.ps1') -InspectOnly
if ($hwnd -isnot [IntPtr] -or $hwnd -eq [IntPtr]::Zero) { throw 'Missing test window' }
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$window = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
if ($window.Current.ProcessId -ne [int]$env:LEGERE_TEST_PID) { throw 'Window identity changed' }
$labels = ConvertFrom-Json -InputObject $env:LEGERE_TEST_LABELS
$timer = [System.Diagnostics.Stopwatch]::StartNew()
do {
    $summary = [ordered]@{}
    foreach ($key in 'page','title','previous','next') {
        $name = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::NameProperty, [string]$labels.$key)
        $items = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants,$name)
        $summary[$key] = $items.Count
        if ($items.Count -eq 1) {
            $control = $items[0].Current
            $summary[$key + 'Role'] = $control.ControlType.ProgrammaticName
            $summary[$key + 'Focusable'] = $control.IsKeyboardFocusable
        }
    }
    if ($summary.page -and $summary.title -and $summary.previous -and $summary.next) { break }
    Start-Sleep -Milliseconds 100
} while ($timer.ElapsedMilliseconds -lt 3500)
$summary | ConvertTo-Json -Compress
