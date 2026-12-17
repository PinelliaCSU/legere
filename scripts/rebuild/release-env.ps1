#requires -Version 7.2
# Call in the same PowerShell process before the locked release builds/tests.
# Only this process and its children inherit the mappings. Preserve caller flags.
& {
    $ErrorActionPreference = 'Stop'
    $separator = [string][char]31
    $flags = if ($env:CARGO_ENCODED_RUSTFLAGS) {
        @($env:CARGO_ENCODED_RUSTFLAGS.Split($separator))
    } elseif ($env:RUSTFLAGS) {
        @($env:RUSTFLAGS -split '\s+' | Where-Object { $_ })
    }
    $flags = @($flags | Where-Object { $_ })
    $root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
    $prefixes = [ordered]@{}
    foreach ($mapping in @(
        @{ path=$env:USERPROFILE; name='home' },
        @{ path=$env:CARGO_HOME; name='cargo' },
        @{ path=$env:RUSTUP_HOME; name='rustup' },
        @{ path=$root; name='legere' }
    )) {
        if ($mapping.path) {
            $from = [IO.Path]::GetFullPath($mapping.path).TrimEnd('\','/')
            $prefixes[$from] = '/build/' + $mapping.name
        }
    }
    foreach ($entry in $prefixes.GetEnumerator()) {
        # Rustc accepts paths with spaces via CARGO_ENCODED_RUSTFLAGS.
        foreach ($from in @($entry.Key, ('\\?\' + $entry.Key))) {
            $flag = '--remap-path-prefix=' + $from + '=' + $entry.Value
            if ($flag -notin $flags) { $flags += $flag }
        }
    }
    $env:CARGO_ENCODED_RUSTFLAGS = $flags -join $separator
}
