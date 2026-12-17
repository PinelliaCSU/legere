# PowerShell 7, Windows. Only the two generated fixtures whose hashes are pinned
# in jobs/stress.rs are accepted. Every sample creates its own ephemeral library.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Fixtures,
    [ValidateRange(3, 20)][int]$Runs = 3,
    [switch]$CompareWriterPriority,
    [switch]$Offline
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$fixturesRoot = (Resolve-Path -LiteralPath $Fixtures).Path
$work = Join-Path $root ('.tmp/rebuild/index-worker-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
$oldTemp = $env:TEMP
$oldTmp = $env:TMP
$oldFixtures = $env:LEGERE_BENCH_FIXTURES
$oldWriter = $env:LEGERE_TEST_WRITER
$oldPdf = $env:LEGERE_REAL_PDF
$workerTest = 'jobs::tests::stress::index_with_foreground_reads_and_progress_saves'
$smokeTest = 'index::tests::real_pdf_extraction_smoke'
$task = $null
try {
    $env:TEMP = $env:TMP = $work
    $env:LEGERE_BENCH_FIXTURES = $fixturesRoot
    $buildArgs = @('test', '--manifest-path', (Join-Path $root 'src-tauri/Cargo.toml'),
        '--locked', '--release', '--features', 'custom-protocol', '--lib', '--no-run',
        '--message-format=json-render-diagnostics')
    if ($Offline) { $buildArgs += '--offline' }
    $build = cargo @buildArgs
    if ($LASTEXITCODE) { throw 'Rust release test build failed' }
    $bin = $build | ForEach-Object { $_ | ConvertFrom-Json } |
        Where-Object { $_.target.name -eq 'legere_lib' -and $_.executable } |
        Select-Object -ExpandProperty executable -First 1
    if (!$bin) { throw 'Rust test binary missing' }
    $path = Join-Path $work 'worker.exe'
    Copy-Item -LiteralPath $bin -Destination $path
    $records = @()
    $cases = if ($CompareWriterPriority) { ('ABBA' * $Runs).ToCharArray() } else { @('normal') * $Runs }
    $n = 0
    foreach ($case in $cases) {
        $n += 1
        $env:LEGERE_TEST_WRITER = if ($CompareWriterPriority) { [string]$case } else { $null }
        $out = Join-Path $work "worker-$n"
        $task = Start-Process -FilePath $path -ArgumentList @(
            '--exact', $workerTest,
            '--ignored', '--nocapture'
        ) -WindowStyle Hidden -RedirectStandardOutput "$out.log" -RedirectStandardError "$out.err" -PassThru
        $samples = @()
        $timer = [System.Diagnostics.Stopwatch]::StartNew()
        while (!$task.HasExited) {
            # Each fixture has its own 600 s watchdog. Also cover deadlocks
            # inside one foreground call or outside the Rust request loop.
            if ($timer.Elapsed.TotalSeconds -ge 1300) { throw 'Worker process watchdog expired' }
            try {
                $task.Refresh()
                if ($task.HasExited) { break }
                $sample = [ordered]@{
                    elapsedMs = $timer.ElapsedMilliseconds
                    cpuMs = [Math]::Round($task.TotalProcessorTime.TotalMilliseconds, 2)
                    privateBytes = $task.PrivateMemorySize64
                    workingSetBytes = $task.WorkingSet64
                    threads = $task.Threads.Count
                }
                if (!$task.HasExited) { $samples += $sample }
            }
            catch {
                # The child may exit between Refresh and the last property read.
                if ($task.HasExited) { break }
                throw
            }
            Start-Sleep -Milliseconds 100
        }
        $task.WaitForExit()
        if ($task.ExitCode) { throw (Get-Content -LiteralPath "$out.err" -Raw) }
        $task.Dispose()
        $task = $null
        if (!$samples.Count) { throw 'No complete process sample' }
        $rows = @(Get-Content -LiteralPath "$out.log" |
            Where-Object { $_ -match '^LEGERE_INDEX ' } |
            ForEach-Object { $_.Substring(13) | ConvertFrom-Json })
        if ($rows.Count -ne 2 -or $rows[0].pages -ne 1200 -or $rows[1].pages -ne 12000) {
            throw 'Both benchmark fixtures must complete'
        }
        $pause = & $path --exact jobs::tests::pause_stops_inside_one_book_and_cancel_close_and_manual_resume_wake_it --nocapture
        if ($LASTEXITCODE) { throw 'Pause/cancel race failed' }
        $actions = @(foreach ($line in $pause) {
            if ($line -match '^index_pause (\w+) pause_us=(\d+) action_to_exit_us=(\d+)') {
                [ordered]@{ action=$Matches[1]; pauseUs=[int]$Matches[2]; actionToExitUs=[int]$Matches[3] }
            }
        })
        if ($actions.Count -ne 3) { throw 'Missing pause, cancellation or shutdown measurement' }
        $samples | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath "$out-process.json" -Encoding utf8NoBOM
        $records += [ordered]@{
            run = $n
            case = [string]$case
            fixtures = $rows
            pauseAtPage8 = $actions
            process = [ordered]@{
                samples = $samples.Count
                lastSampleMs = $samples[-1].elapsedMs
                cpuMs = $samples[-1].cpuMs
                maxPrivateBytes = ($samples.privateBytes | Measure-Object -Maximum).Maximum
                maxWorkingSetBytes = ($samples.workingSetBytes | Measure-Object -Maximum).Maximum
                maxThreads = ($samples.threads | Measure-Object -Maximum).Maximum
            }
        }
    }
    # Run the separate extraction smoke with the same binary, after timing.
    $env:LEGERE_TEST_WRITER = $null
    $env:LEGERE_REAL_PDF = Join-Path $fixturesRoot 'reader/mixed-1200.pdf'
    $fixtureHash = (Get-FileHash -LiteralPath $env:LEGERE_REAL_PDF -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($fixtureHash -ne $records[0].fixtures[0].fixtureSha256) { throw 'PDF changed during benchmark' }
    $smoke = & $path --exact $smokeTest --ignored --nocapture
    if ($LASTEXITCODE) { throw 'Real PDF extraction failed' }
    $measure = @(foreach ($line in $smoke) {
        if ($line -match 'real pdf: pages=(\d+) with_text=(\d+) total_chars=(\d+)') {
            [ordered]@{
                test = $smokeTest
                fixtureSha256 = $fixtureHash
                pages = [int]$Matches[1]
                pagesWithText = [int]$Matches[2]
                characters = [int]$Matches[3]
            }
        }
    })
    if ($measure.Count -ne 1 -or $measure[0].pages -ne 1200 -or
        $measure[0].pagesWithText -ne 1200 -or $measure[0].characters -ne 244869) {
        throw 'Unexpected extraction result for mixed-1200.pdf'
    }
    $report = [ordered]@{
        build = 'Windows release, custom-protocol, single worker, new process per run'
        executableSha256 = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
        workerTest = $workerTest
        extractionSmoke = $measure[0]
        load = if ($CompareWriterPriority) {
            'Two test threads share one CPU. Rival runs 32ms then waits 12ms. A uses below-normal priority throughout. B resumes normal priority around the write lock. Foreground thread unrestricted.'
        } else { 'Production writer, no artificial CPU load' }
        rust = (rustc --version)
        processor = $env:PROCESSOR_IDENTIFIER
        sampling = 'Process sampled every ~100ms across both files. Includes the warmed test harness. SQLite WAL sampled during each foreground round. Nearest-rank latency in microseconds.'
        records = $records
    }
    $json = $report | ConvertTo-Json -Depth 10
    Set-Content -LiteralPath (Join-Path $work 'report.json') -Encoding utf8NoBOM -Value $json
    Write-Output $json
}
finally {
    $env:TEMP = $oldTemp
    $env:TMP = $oldTmp
    $env:LEGERE_BENCH_FIXTURES = $oldFixtures
    $env:LEGERE_TEST_WRITER = $oldWriter
    $env:LEGERE_REAL_PDF = $oldPdf
    if ($null -ne $task) {
        if (!$task.HasExited) {
            $task.Kill()
            [void]$task.WaitForExit(10000)
        }
        $task.Dispose()
    }
}
