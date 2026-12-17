@echo off
setlocal DisableDelayedExpansion
pushd "%~dp0" || exit /b 1
if not defined CARGO_TARGET_DIR set "CARGO_TARGET_DIR=%CD%\src-tauri\target"
set "RELEASE_DIR=%CARGO_TARGET_DIR%\release"
echo Read-only Legere diagnostics. No program will be launched.
echo Build location: "%RELEASE_DIR%\legere.exe"
if not exist "%RELEASE_DIR%\legere.exe" echo Build not found. Check CARGO_TARGET_DIR and the release build.
if exist "%RELEASE_DIR%\startup-error.txt" echo Existing startup error: "%RELEASE_DIR%\startup-error.txt"
echo Check the latest startup time and version in the logs before drawing conclusions.
echo Possible log locations in startup order:
if defined LEGERE_LOG_DIR echo   "%LEGERE_LOG_DIR%"
if defined LEGERE_DATA_DIR echo   "%LEGERE_DATA_DIR%\logs"
if defined APPDATA echo   "%APPDATA%\com.legere.reader\logs"
if defined LOCALAPPDATA echo   "%LOCALAPPDATA%\Legere\logs"
if defined TEMP echo   "%TEMP%\legere\logs"
echo Keep personal paths and reading data private when reporting errors.
popd
if /i not "%~1"=="--no-pause" pause
