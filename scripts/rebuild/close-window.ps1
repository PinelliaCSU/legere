# The first visible unowned window of a WebView process can be a helper
# window. Select the single real reader by title and owner PID. Test only.
param([switch]$InspectOnly)
$ErrorActionPreference = 'Stop'
$target = Get-Process -Id ([int]$env:LEGERE_TEST_PID) -ErrorAction Stop
if ($target.Path -ne $env:LEGERE_TEST_EXE) { throw 'Unexpected test process' }
$root = Get-Item -LiteralPath $env:LEGERE_TEST_ROOT
if ($root.Parent.FullName.TrimEnd('\') -ne [IO.Path]::GetTempPath().TrimEnd('\') -or
    $root.Name -notmatch '^legere-desktop-[a-zA-Z0-9_-]+$') { throw 'Unexpected test directory' }
$ready = Get-Content -LiteralPath (Join-Path $root.FullName 'ready.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($ready.pid -ne $target.Id) { throw 'Unexpected isolation marker' }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class LegereTestWindow {
    delegate bool Callback(IntPtr window, IntPtr context);
    [DllImport("user32.dll")] static extern bool EnumWindows(Callback cb, IntPtr ctx);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int length);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
    static bool BelongsTo(IntPtr hwnd, uint process) {
        uint pid;
        return GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == process;
    }
    public static IntPtr Find(uint pid) {
        IntPtr found = IntPtr.Zero;
        int count = 0;
        EnumWindows(delegate(IntPtr hwnd, IntPtr ctx) {
            if (!BelongsTo(hwnd,pid) || !IsWindowVisible(hwnd) || GetWindow(hwnd,4) != IntPtr.Zero) return true;
            StringBuilder text = new StringBuilder(80);
            GetWindowText(hwnd,text,text.Capacity);
            if (text.ToString() == "Legere") { found = hwnd; count++; }
            return true;
        },IntPtr.Zero);
        if (count != 1 || !BelongsTo(found,pid))
            throw new InvalidOperationException("Expected a unique visible Legere window in this test process");
        return found;
    }
    public static bool Close(uint pid, IntPtr defaultWindow) {
        IntPtr found = Find(pid);
        if (!PostMessage(found,0x0010,IntPtr.Zero,IntPtr.Zero))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        return found != defaultWindow;
    }
}
'@
if ($InspectOnly) {
    [LegereTestWindow]::Find($target.Id)
    return
}
$other = [LegereTestWindow]::Close($target.Id, $target.MainWindowHandle)
[pscustomobject]@{ differentWindow = $other } | ConvertTo-Json -Compress
