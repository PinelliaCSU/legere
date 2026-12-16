@echo off
setlocal
pushd "%~dp0" || exit /b 1
if not defined CARGO_TARGET_DIR set "CARGO_TARGET_DIR=%CD%\src-tauri\target"

echo [1/3] Building frontend...
call pnpm build
if errorlevel 1 goto :fail

echo [2/3] Building Windows release with embedded assets...
cargo build --manifest-path src-tauri\Cargo.toml --locked --release --features custom-protocol
if errorlevel 1 goto :fail

echo [3/3] Starting Legere...
start "" "%CARGO_TARGET_DIR%\release\legere.exe"
if errorlevel 1 goto :fail
popd
exit /b 0

:fail
echo Build or launch failed. See the error above.
popd
exit /b 1
