# Windows PowerShell 7. No application directories or user-provided databases.
# All inputs come from this invocation's isolated Rust migration fixtures.
[CmdletBinding()]
param([switch]$Offline)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$work = Join-Path $root ('.tmp/rebuild/index-restore-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
$oldTemp = $env:TEMP
$oldTmp = $env:TMP
try {
    $env:TEMP = $env:TMP = $work
    $flags = @('--manifest-path', (Join-Path $root 'src-tauri/Cargo.toml'),
        '--locked', '--release', '--features', 'custom-protocol')
    if ($Offline) { $flags += '--offline' }
    $suite = cargo test @flags --lib db::upgrade_tests -- --test-threads=1
    if ($LASTEXITCODE) { throw 'Migration regression suite failed' }
    $suite | Set-Content -LiteralPath (Join-Path $work 'tests.txt') -Encoding utf8NoBOM
    $build = cargo build @flags --example restore_v12 --message-format=json-render-diagnostics
    if ($LASTEXITCODE) { throw 'Could not build restore_v12' }
    $tool = $build | ForEach-Object { $_ | ConvertFrom-Json } |
        Where-Object { $_.target.name -eq 'restore_v12' -and $_.executable } |
        Select-Object -ExpandProperty executable -First 1
    if (!$tool) { throw 'No restore_v12 executable' }
    $cases = @(
        @{ name='transition'; schema=2; pattern='legere-test-v2-upgrade-*'; expected='4,1,0,2,3,0,0,0,0' },
        @{ name='changes'; schema=3; pattern='legere-test-v13-downgrade-*'; expected='2,4,1,1,1,1,0,0,0' },
        @{ name='damaged'; schema=3; pattern='legere-test-v1-damaged-rollback-*'; expected='4,1,0,2,2,0,1,2,1' }
    )
    $runs = @(foreach ($case in $cases) {
        $version = $case.schema
        $pattern = $case.pattern
        $source = @(Get-ChildItem -LiteralPath $work -Directory -Filter $pattern)
        if ($source.Count -ne 1) { throw "Missing isolated v$version fixture" }
        $old = @(Get-ChildItem -LiteralPath $source[0].FullName -File -Filter '*.v1.bak')
        $pattern = if ($version -eq 2) { '*.v2.bak' } else { 'legere.db' }
        $new = @(Get-ChildItem -LiteralPath $source[0].FullName -File -Filter $pattern)
        if ($old.Count -ne 1 -or $new.Count -ne 1) { throw "Missing synthetic v$version source" }
        $paths = @($old[0].FullName, $new[0].FullName)
        if (Test-Path -LiteralPath ($paths[1] + '-wal')) { $paths += ($paths[1] + '-wal') }
        $out = Join-Path $work ('restored-' + $case.name)
        $before = (Get-FileHash -LiteralPath $paths -Algorithm SHA256).Hash
        $result = & $tool $paths[0] $paths[1] $out
        if ($LASTEXITCODE) { throw "CLI v$version export failed" }
        $report = $result | ConvertFrom-Json
        $actual = @($report.matchedDocuments, $report.unmergedDocuments, $report.newDocuments,
            $report.progressRecords, $report.bookmarks, $report.reassignedBookmarkIds,
            $report.repairedFtsRows, $report.removedFtsRows, $report.orphanedTextRows) -join ','
        if ($actual -ne $case.expected) { throw "Unexpected $($case.name) counts $actual" }
        $list = @(Get-Content -LiteralPath (Join-Path $out 'unmerged.json') -Raw | ConvertFrom-Json)
        if ($list.Count -ne $report.unmergedDocuments) { throw 'Unmerged list count differs' }
        $generated = @('legere.db', 'reading-v13.sqlite', 'unmerged.json') |
            ForEach-Object { Join-Path $out $_ }
        $published = (Get-FileHash -LiteralPath $generated -Algorithm SHA256).Hash
        $null = & $tool $paths[0] $paths[1] $out 2>&1
        if ($LASTEXITCODE -ne 1) { throw 'Existing directory was not refused' }
        $after = (Get-FileHash -LiteralPath $paths -Algorithm SHA256).Hash
        $repeated = (Get-FileHash -LiteralPath $generated -Algorithm SHA256).Hash
        if (($before -join ',') -ne ($after -join ',') -or ($published -join ',') -ne ($repeated -join ',')) {
            throw 'An input or published output was changed'
        }
        [ordered]@{
            case = $case.name
            fromSchema = $version
            toSchema = 1
            report = $report
            unmergedReasons = @($list.reason)
            inputSha256 = [ordered]@{
                backup = $before[0]
                current = $before[1]
                currentWal = if ($paths.Count -gt 2) { $before[2] } else { $null }
            }
            outputSha256 = [ordered]@{
                database = $published[0]
                archive = $published[1]
                unmerged = $published[2]
            }
            sameInputHashes = $true
            refusedOverwrite = $true
            sameOutputHashes = $true
        }
    })
    $report = [ordered]@{
        build = 'Windows release, custom-protocol'
        executableSha256 = (Get-FileHash -LiteralPath $tool -Algorithm SHA256).Hash.ToLowerInvariant()
        suite = $suite | Where-Object { $_ -match '^test result:' }
        records = $runs
    }
    $json = $report | ConvertTo-Json -Depth 6
    Set-Content -LiteralPath (Join-Path $work 'report.json') -Encoding utf8NoBOM -Value $json
    Write-Output $json
}
finally {
    $env:TEMP = $oldTemp
    $env:TMP = $oldTmp
}
