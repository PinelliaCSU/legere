# Run after the two locked Windows release builds in README.md.
# This script packages the already tested exe. It never runs an installer.
#requires -Version 7.2
[CmdletBinding()]
param(
    [ValidatePattern('^[A-Za-z0-9_-]+$')][string]$Suffix,
    [switch]$VerifyOnly,
    [string]$PackageDirectory,
    [string]$PayloadDirectory
)
$ErrorActionPreference = 'Stop'
if (([bool]$PackageDirectory -ne [bool]$PayloadDirectory) -or ($PackageDirectory -and !$VerifyOnly)) {
    throw 'For a staged release use -VerifyOnly -PackageDirectory DIR -PayloadDirectory DIR'
}
function Confirm-ReleaseFiles {
    param([string]$Check, [string[]]$Paths)
    python -B scripts/rebuild/package_integrity.py $Check @Paths
    if ($LASTEXITCODE) { throw "Release $Check check failed" }
}
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
Push-Location -LiteralPath $root
try {
    $version = (Get-Content package.json -Raw | ConvertFrom-Json).version
    if ($version -notmatch '^\d+\.\d+\.\d+$' -or
        $version -ne (Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version) {
        throw 'Invalid or inconsistent package versions'
    }
    $msiName = "Legere_$($version)_x64_en-US.msi"
    $setupName = "Legere_$($version)_x64-setup.exe"
    $expectedNames = @('legere.exe', 'restore_v12.exe', $msiName, $setupName, 'index-rollback.md', 'WINDOWS.txt', 'SHA256SUMS.txt')
    if ($PackageDirectory) {
        # Verify the package supplied by the caller even if target/ contains
        # a different build. Re-extract both installers before any GUI tests.
        $release = (Resolve-Path -LiteralPath $PackageDirectory).Path
        Confirm-ReleaseFiles archive (@($release) + $expectedNames)
        $restore = Get-Item -LiteralPath (Join-Path $release 'restore_v12.exe')
    } else {
        $target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { 'src-tauri/target' }
        $release = (Resolve-Path -LiteralPath (Join-Path $target 'release')).Path
        $restore = Get-Item -LiteralPath (Join-Path $release 'examples/restore_v12.exe')
        $msiName = "bundle/msi/$msiName"
        $setupName = "bundle/nsis/$setupName"
    }
    $exe = Get-Item -LiteralPath (Join-Path $release 'legere.exe')
    $hash = (Get-FileHash -LiteralPath $exe.FullName).Hash
    $restoreHash = (Get-FileHash -LiteralPath $restore.FullName).Hash
    Confirm-ReleaseFiles privacy @($exe.FullName, $restore.FullName)
    if ($exe.VersionInfo.ProductName -ne 'Legere' -or $exe.VersionInfo.ProductVersion -ne $version) {
        throw 'Wrong release binary'
    }
    $name = 'Legere-v' + $version + '-windows-x64'
    if ($Suffix) { $name += '-' + $Suffix }
    $output = Join-Path $root "artifacts/$name"
    $zip = "$output.zip"
    if (!$VerifyOnly) {
        foreach ($path in @($output, $zip, "$zip.sha256")) {
            if (Test-Path -LiteralPath $path) { throw "Destination already exists. Use -Suffix to retain $path" }
        }
        pnpm exec tauri bundle --bundles msi nsis --ci
        if ($LASTEXITCODE) { throw "Tauri bundle failed ($LASTEXITCODE)" }
    }
    if ((Get-FileHash -LiteralPath $exe.FullName).Hash -ne $hash -or
        (Get-FileHash -LiteralPath $restore.FullName).Hash -ne $restoreHash) { throw 'Release changed while bundling' }
    $msi = Get-Item -LiteralPath (Join-Path $release $msiName)
    $setup = Get-Item -LiteralPath (Join-Path $release $setupName)
    Confirm-ReleaseFiles privacy @($msi.FullName, $setup.FullName)
    if ($setup.VersionInfo.ProductVersion -ne $version -or $setup.VersionInfo.ProductName -ne 'Legere') {
        throw 'Unexpected NSIS metadata'
    }
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $db = $installer.OpenDatabase($msi.FullName, 0)
    $view = $db.OpenView("SELECT Property,Value FROM Property WHERE Property='ProductName' OR Property='ProductVersion'")
    $view.Execute()
    $properties = @{}
    while ($row = $view.Fetch()) { $properties[$row.StringData(1)] = $row.StringData(2) }
    $view.Close()
    if ($properties.ProductName -ne 'Legere' -or $properties.ProductVersion -ne $version) {
        throw 'Unexpected MSI metadata'
    }
    $view = $db.OpenView('SELECT FileName,FileSize,Version FROM File')
    $view.Execute()
    $found = 0
    while ($row = $view.Fetch()) {
        if ($row.StringData(1) -eq 'legere.exe' -and $row.IntegerData(2) -eq $exe.Length -and
            $row.StringData(3) -eq "$version.0") { $found++ }
    }
    $view.Close()
    if ($found -ne 1) { throw 'Wrong MSI payload size or version' }

    # Tauri's cached WiX decompiler reads the cabinet without installing it.
    $dark = Get-ChildItem -Path "$env:LOCALAPPDATA/tauri/WixTools*/dark.exe" -File |
        Sort-Object FullName -Descending | Select-Object -First 1
    if (!$dark) { throw 'The WiX dark.exe tool is missing' }
    $scratch = Join-Path $root ('.tmp/rebuild/msi-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $scratch | Out-Null
    $wxs = Join-Path $scratch 'package.wxs'
    & $dark.FullName -nologo -x $scratch -o $wxs $msi.FullName
    if ($LASTEXITCODE) { throw 'Could not extract MSI for comparison' }
    # The decompiler generates package.wxs with local extraction paths.
    # Check every actual cabinet member, excluding only that generated file.
    $members = @(Get-ChildItem -LiteralPath $scratch -File -Recurse | Where-Object { $_.FullName -ne $wxs })
    $copies = @($members | Where-Object { $_.Length -eq $exe.Length })
    if ($copies.Count -ne 1) { throw 'Expected exactly one executable of the tested size' }
    Confirm-ReleaseFiles privacy $members.FullName
    node scripts/rebuild/verify-payload.mjs $exe.FullName $copies[0].FullName MSI
    if ($LASTEXITCODE) { throw 'Unexpected changes in MSI payload' }
    [IO.File]::Copy($copies[0].FullName, (Join-Path $scratch 'legere.exe'), $false)
    Write-Output "Isolated payload test path $scratch/legere.exe"
    $nsis = Join-Path $scratch 'nsis'
    New-Item -ItemType Directory -Path $nsis | Out-Null
    $unpacked = Join-Path $nsis 'legere.exe'
    python -B scripts/rebuild/extract-nsis.py $setup.FullName $exe.FullName $unpacked
    if ($LASTEXITCODE) { throw 'Could not extract solid NSIS payload' }
    node scripts/rebuild/verify-payload.mjs $exe.FullName $unpacked NSS
    if ($LASTEXITCODE) { throw 'Unexpected changes in NSIS payload' }
    if ($PackageDirectory) {
        Confirm-ReleaseFiles payloads @($scratch, $PayloadDirectory)
    }
    Write-Output "Isolated payload test path $unpacked"
    Write-Output "Legere $version verified, standalone SHA-256 $hash"
    if ($VerifyOnly) { return }

    node scripts/rebuild/v13-archive.mjs $scratch
    if ($LASTEXITCODE) { throw 'Could not stage the v1.3 package instructions' }
    New-Item -ItemType Directory -Path $output | Out-Null
    $sources = @($exe,$restore,$msi,$setup,(Get-Item -LiteralPath (Join-Path $scratch 'index-rollback.md')),(Get-Item -LiteralPath (Join-Path $scratch 'WINDOWS.txt')))
    $sums = foreach ($file in $sources) {
        $path = Join-Path $output $file.Name
        [IO.File]::Copy($file.FullName, $path, $false)
        $sha = (Get-FileHash -LiteralPath $path).Hash
        if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne $sha) { throw "Copy mismatch $path" }
        $sha.ToLowerInvariant() + '  ' + $file.Name
    }
    $sums | Set-Content -LiteralPath (Join-Path $output 'SHA256SUMS.txt') -Encoding ascii
    [IO.Compression.ZipFile]::CreateFromDirectory($output,$zip)
    Confirm-ReleaseFiles archive (@($output) + $expectedNames)
    $zipHash = (Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant()
    ($zipHash + '  ' + [IO.Path]::GetFileName($zip)) | Set-Content -LiteralPath "$zip.sha256" -Encoding ascii
    Write-Output $output
    Write-Output "$zipHash  $zip"
} finally {
    Pop-Location
}
