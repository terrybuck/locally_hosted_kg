<#
.SYNOPSIS
    Installs (or removes) Start Menu and optional Windows Startup shortcuts for the repo_graphs KG tray app.

.EXAMPLE
    # Install Start Menu shortcut + auto-start on Windows login + launch now
    powershell -ExecutionPolicy Bypass -File scripts\windows\install-windows-tray.ps1 -Startup -Launch

.EXAMPLE
    # Install Start Menu shortcut only (you can still toggle "Start with Windows" inside the tray menu)
    powershell -ExecutionPolicy Bypass -File scripts\windows\install-windows-tray.ps1

.EXAMPLE
    # Remove shortcuts
    powershell -ExecutionPolicy Bypass -File scripts\windows\install-windows-tray.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [switch]$Startup,
    [switch]$Launch,
    [switch]$Build,
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$TrayScript = Join-Path $ScriptDir "kg-tray.ps1"
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path

if (-not (Test-Path $TrayScript)) {
    throw "Could not find kg-tray.ps1 at $TrayScript"
}

$ProgramsDir = [Environment]::GetFolderPath("Programs")
$StartupDir = [Environment]::GetFolderPath("Startup")
$StartMenuShortcut = Join-Path $ProgramsDir "repo_graphs KG.lnk"
$StartupShortcut = Join-Path $StartupDir "repo_graphs KG.lnk"

if ($Uninstall.IsPresent) {
    foreach ($lnk in @($StartMenuShortcut, $StartupShortcut)) {
        if (Test-Path $lnk) {
            Remove-Item -Path $lnk -Force
            Write-Host "Removed shortcut: $lnk"
        }
    }
    Write-Host "Uninstall complete."
    exit 0
}

function New-TrayShortcut {
    param([string]$ShortcutPath)
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
    $shortcut.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$TrayScript`""
    $shortcut.WorkingDirectory = $RepoRoot
    $shortcut.WindowStyle = 7
    $shortcut.Description = "repo_graphs Knowledge Graph Service Tray"
    $shortcut.Save()
    Write-Host "Created shortcut: $ShortcutPath"
}

New-TrayShortcut -ShortcutPath $StartMenuShortcut

if ($Startup.IsPresent) {
    New-TrayShortcut -ShortcutPath $StartupShortcut
}

Write-Host ""
Write-Host "repo_graphs KG Windows tray shortcuts installed."
Write-Host "You can also toggle 'Start with Windows' anytime from the tray icon menu."

if ($Launch.IsPresent) {
    $launchArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$TrayScript`""
    if ($Build.IsPresent) {
        $launchArgs = "$launchArgs -Build"
    }
    Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" `
        -ArgumentList $launchArgs `
        -WindowStyle Hidden
    Write-Host "Launched repo_graphs KG tray icon."
}
