#requires -Version 7.2
# Rebuild committed sources, without untracked files, a development server,
# existing node_modules or the working checkout's Cargo target directory.
# Leave the isolated temporary tree and logs available for failure diagnosis.
[CmdletBinding()]
param(
    [string]$Baseline = '.tmp/rebuild/v12.exe',
    [switch]$Offline
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$old = (Resolve-Path -LiteralPath $Baseline).Path
$commit = git -C $root rev-parse --verify HEAD
if ($LASTEXITCODE -or $commit -notmatch '^[a-f0-9]{40}$') { throw 'Expected a committed source tree' }
$work = Join-Path ([IO.Path]::GetTempPath()) ('legere-source-' + [guid]::NewGuid().ToString('N'))
$src = Join-Path $work 'src'
New-Item -ItemType Directory -Path $work,$src | Out-Null
Write-Output "Isolated build: $work"
$steps = [ordered]@{}
function Invoke-LegereCheck {
    param([string]$Name, [string]$File, [string[]]$Arguments)
    $log = Join-Path $work ($Name + '.log')
    Write-Output "Checking $Name"
    & $File @Arguments *> $log
    $steps[$Name] = $LASTEXITCODE
    if ($LASTEXITCODE -ne 0) {
        Get-Content -LiteralPath $log -Tail 15 | Write-Output
        throw "$Name failed ($LASTEXITCODE)"
    }
}
function Get-LegereDigest([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
$backup = @{}
foreach ($key in @('CARGO_TARGET_DIR','CARGO_ENCODED_RUSTFLAGS','LEGERE_BENCH_FIXTURES','LEGERE_REAL_PDF','NO_COLOR')) {
    $backup[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
Push-Location -LiteralPath $src
try {
    $tar = Join-Path $work 'source.tar'
    Invoke-LegereCheck archive git @('-C',$root,'archive','--format=tar','--output',$tar,$commit)
    Invoke-LegereCheck extract tar @('-xf',$tar)
    Invoke-LegereCheck inputs node @('scripts/rebuild/browser-inputs.mjs')
    $inputsHash = (Get-Content -Raw -LiteralPath (Join-Path $work 'inputs.log')).Trim()
    if ($inputsHash -cnotmatch '^[0-9a-f]{64}$') { throw 'Missing archived browser input digest' }
    # The isolated source export has no .git directory. Read v1.3 from the original clone.
    Invoke-LegereCheck releaseInputs node @('scripts/rebuild/release-inputs.mjs',$root)
    $releaseInputs = Get-Content -Raw -LiteralPath (Join-Path $work 'releaseInputs.log') | ConvertFrom-Json
    if ($releaseInputs.sha256 -cnotmatch '^[0-9a-f]{64}$' -or $releaseInputs.count -lt 1) {
        throw 'Missing archived native and recovery input digest'
    }
    $env:CARGO_TARGET_DIR = Join-Path $work 'target'
    $env:NO_COLOR = '1'
    & ./scripts/rebuild/release-env.ps1
    $install = @('install','--frozen-lockfile')
    $flags = @('--locked','--manifest-path','src-tauri/Cargo.toml','--release','--features','custom-protocol')
    if ($Offline) {
        $install += '--offline'
        $flags += '--offline'
    }
    Invoke-LegereCheck dependencies pnpm $install
    foreach ($task in @('check-contracts','check-theme','typecheck','test','build')) {
        Invoke-LegereCheck $task pnpm @($task)
    }
    $unit = (Get-Content -LiteralPath (Join-Path $work 'test.log') -Raw) -replace '\x1b\[[0-9;]*m',''
    if ($unit -notmatch 'Tests\s+(\d+) passed \((\d+)\)' -or $Matches[1] -ne $Matches[2] -or [int]$Matches[1] -lt 332) {
        throw 'Incomplete frontend suite'
    }
    $frontend = [int]$Matches[1]
    Invoke-LegereCheck deadline node @('scripts/rebuild/check-open.mjs')
    Invoke-LegereCheck timeline node @('--test','scripts/rebuild/frame-trace.test.mjs')
    Invoke-LegereCheck turns node @('--test','scripts/rebuild/turn-validation.test.mjs')
    Invoke-LegereCheck assets node @('--test','scripts/rebuild/embedded-assets.test.mjs')
    Invoke-LegereCheck watch node @('--test','scripts/rebuild/watch-sample.test.mjs')
    Invoke-LegereCheck integrity python @('-B','scripts/rebuild/test_package_integrity.py')
    $samples = Join-Path $work 'fixtures'
    Invoke-LegereCheck fixtures python @('-B','scripts/rebuild/make-fixtures.py','--out',$samples,'--range','--stress','--extra','--large-scan')
    $env:LEGERE_BENCH_FIXTURES = $samples
    $env:LEGERE_REAL_PDF = Join-Path $samples 'reader/mixed-1200.pdf'
    Invoke-LegereCheck program cargo (@('build') + $flags)
    Invoke-LegereCheck restore cargo (@('build') + $flags + @('--example','restore_v12'))
    $program = Join-Path $env:CARGO_TARGET_DIR 'release/legere.exe'
    $cli = Join-Path $env:CARGO_TARGET_DIR 'release/examples/restore_v12.exe'
    Invoke-LegereCheck paths python @('-B','scripts/rebuild/package_integrity.py','privacy',$program,$cli)
    Invoke-LegereCheck regular cargo (@('test') + $flags + @('--lib'))
    Invoke-LegereCheck special cargo (@('test') + $flags + @('--lib','--','--ignored','--nocapture','--test-threads=1'))
    $reportArgs = @('scripts/rebuild/release-results.mjs',(Join-Path $work 'regular.log'),
        (Join-Path $work 'special.log'),$program,$cli)
    if ($Offline) { $reportArgs += '--offline' }
    Invoke-LegereCheck rust node $reportArgs
    $rust = Get-Content -LiteralPath (Join-Path $work 'rust.log') -Raw | ConvertFrom-Json
    $desktop = @('scripts/rebuild/desktop.mjs','--samples',$samples,'--exe',$program)
    $i1 = Join-Path $work 'reading.json'
    $roundTrip = Join-Path $work 'upgrade.json'
    Invoke-LegereCheck reading node ($desktop + @('--integration','--indexing','--verify-assets','--out',$i1))
    Invoke-LegereCheck upgrade node ($desktop + @('--upgrade','--baseline',$old,'--restore',$cli,'--out',$roundTrip))
    $journey = Get-Content -LiteralPath $i1 -Raw | ConvertFrom-Json
    $up = Get-Content -LiteralPath $roundTrip -Raw | ConvertFrom-Json
    if (!$journey.isolated -or !$journey.restarted -or !$up.isolated -or !$up.originalBackupUnchanged) {
        throw 'Incomplete clean-build journeys'
    }
    $baselineHash = Get-LegereDigest $old
    if (($journey.programs -join ',') -ne $rust.programSha256 -or
        ($up.programs -join ',') -ne ($baselineHash + ',' + $rust.programSha256)) {
        throw 'Unexpected desktop executable in clean-build verification'
    }
    $report = [ordered]@{
        source=$commit
        browserInputsSha256=$inputsHash
        releaseInputs=$releaseInputs
        sourceTree=(git -C $root rev-parse "$commit^{tree}")
        offline=[bool]$Offline
        steps=$steps
        frontend=$frontend
        rust=$rust
        pnpmLock=(Get-LegereDigest 'pnpm-lock.yaml')
        cargoLock=(Get-LegereDigest 'src-tauri/Cargo.lock')
        baseline=$baselineHash
        integration=@{isolated=$journey.isolated; restarted=$journey.restarted; page=$journey.savedPage; assets=$journey.assets;
            indexed=$journey.indexed; hits=$journey.backgroundHits; shutdowns=$journey.shutdowns; programs=$journey.programs}
        upgrade=@{isolated=$up.isolated; before=$up.before; after=$up.afterUpgrade; rollback=$up.afterRollback;
            originalBackupUnchanged=$up.originalBackupUnchanged; shutdowns=$up.shutdowns; programs=$up.programs}
    }
    $path = Join-Path $work 'clean-release.json'
    $report | ConvertTo-Json -Depth 14 | Set-Content -LiteralPath $path -Encoding utf8NoBOM
    Write-Output "Verified $commit. Report: $path"
} finally {
    Pop-Location
    foreach ($key in $backup.Keys) { [Environment]::SetEnvironmentVariable($key,$backup[$key],'Process') }
}
