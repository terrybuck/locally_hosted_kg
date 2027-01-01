<#
.SYNOPSIS
    Lightweight Windows system tray controller for the repo_graphs Knowledge Graph stack.

.DESCRIPTION
    Polls http://127.0.0.1:8787/health without blocking the UI thread, renders a
    green/amber/red tray status icon, and wraps `docker compose` for Start,
    Restart, Rebuild, Stop, and Stop & Quit. Requires only built-in Windows
    PowerShell (.NET WinForms) and Docker Desktop.

.PARAMETER NoAutoStart
    Launch the tray icon without automatically running `docker compose up -d`.

.PARAMETER Build
    Run `docker compose up -d --build` on startup instead of `docker compose up -d`.

.PARAMETER WaitForDockerSeconds
    Maximum seconds to wait for Docker Desktop to become ready on startup (default: 90).
#>
[CmdletBinding()]
param(
    [switch]$NoAutoStart,
    [switch]$Build,
    [int]$WaitForDockerSeconds = 90
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http

# Native DestroyIcon so generated HICON handles are freed cleanly on exit.
if (-not ("RepoGraphs.NativeIcon" -as [type])) {
    Add-Type -Namespace "RepoGraphs" -Name "NativeIcon" -MemberDefinition @"
        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Auto)]
        public static extern bool DestroyIcon(System.IntPtr handle);
"@
}

# Single-instance guard so Startup + manual launch never create duplicate tray icons.
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\RepoGraphsKgTray", [ref]$createdNew)
if (-not $createdNew) {
    $mutex.Dispose()
    exit 0
}

$ScriptPath = $MyInvocation.MyCommand.Path
$ScriptDir = Split-Path -Parent $ScriptPath
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path
$ComposeFile = Join-Path $RepoRoot "docker-compose.yml"

if (-not (Test-Path $ComposeFile)) {
    [System.Windows.Forms.MessageBox]::Show(
        "Could not find docker-compose.yml at:`r`n$RepoRoot",
        "repo_graphs KG",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
    $mutex.ReleaseMutex()
    $mutex.Dispose()
    exit 1
}

$HealthUrl = "http://127.0.0.1:8787/health"
$McpUrl = "http://127.0.0.1:8787/mcp"
$BrowserUrl = "http://127.0.0.1:3000"

$LogDir = Join-Path $env:LOCALAPPDATA "repo_graphs"
if (-not (Test-Path $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}
$LogFile = Join-Path $LogDir "kg-tray.log"
if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 1048576)) {
    Move-Item -Path $LogFile -Destination "$LogFile.old" -Force
}

$StartupShortcutPath = Join-Path ([Environment]::GetFolderPath("Startup")) "repo_graphs KG.lnk"

function Write-TrayLog {
    param([string]$Message)
    $stamp = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    try {
        Add-Content -Path $LogFile -Value "[$stamp] $Message" -Encoding UTF8
    } catch {
        # Best-effort logging only.
    }
}

function New-StatusIcon {
    param([System.Drawing.Color]$FillColor)

    $size = 32
    $bitmap = New-Object System.Drawing.Bitmap($size, $size)
    $gfx = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $gfx.Clear([System.Drawing.Color]::Transparent)

        $brush = New-Object System.Drawing.SolidBrush($FillColor)
        $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(220, 20, 24, 31), 2)
        try {
            $gfx.FillEllipse($brush, 3, 3, $size - 6, $size - 6)
            $gfx.DrawEllipse($pen, 3, 3, $size - 6, $size - 6)
        } finally {
            $brush.Dispose()
            $pen.Dispose()
        }

        $hIcon = $bitmap.GetHicon()
        $icon = [System.Drawing.Icon]::FromHandle($hIcon)
        return @{
            Icon = $icon
            Handle = $hIcon
        }
    } finally {
        $gfx.Dispose()
        $bitmap.Dispose()
    }
}

$IconGreen = New-StatusIcon ([System.Drawing.Color]::FromArgb(34, 197, 94))
$IconAmber = New-StatusIcon ([System.Drawing.Color]::FromArgb(245, 158, 11))
$IconRed = New-StatusIcon ([System.Drawing.Color]::FromArgb(239, 68, 68))

function Read-DotEnvValue {
    param(
        [string]$EnvPath,
        [string]$Key
    )
    if (-not (Test-Path $EnvPath)) {
        return $null
    }
    $result = $null
    foreach ($line in Get-Content -Path $EnvPath -ErrorAction SilentlyContinue) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
        if ($trimmed -match '^export\s+(.+)$') {
            $trimmed = $Matches[1].Trim()
        }
        $idx = $trimmed.IndexOf("=")
        if ($idx -lt 1) { continue }
        if ($trimmed.Substring(0, $idx).Trim() -ne $Key) { continue }
        $rawVal = $trimmed.Substring($idx + 1).Trim()
        if ($rawVal.Length -ge 2 -and (($rawVal.StartsWith('"') -and $rawVal.EndsWith('"')) -or ($rawVal.StartsWith("'") -and $rawVal.EndsWith("'")))) {
            $result = $rawVal.Substring(1, $rawVal.Length - 2).Trim()
        } else {
            $result = ($rawVal -replace '\s+#.*$', '').Trim()
        }
    }
    return $result
}

$DotEnvPath = Join-Path $RepoRoot ".env"
$CloudflareComposeFile = Join-Path $RepoRoot "docker-compose.cloudflare.yml"
$BackupComposeFile = Join-Path $RepoRoot "docker-compose.backup.yml"
$script:ComposeBaseArgs = "compose"
$script:TrayApiToken = $null
$script:LastDotEnvSignature = $null

$HttpClient = New-Object System.Net.Http.HttpClient
$HttpClient.Timeout = [TimeSpan]::FromSeconds(2)

function Sync-TrayEnvConfig {
    param([switch]$Force)

    $envExists = Test-Path $DotEnvPath
    $dotEnvStamp = if ($envExists) {
        try { (Get-Item -Path $DotEnvPath).LastWriteTimeUtc.Ticks.ToString() } catch { "exists" }
    } else {
        "missing"
    }
    $cfFileFlag = if (Test-Path $CloudflareComposeFile) { "1" } else { "0" }
    $backupFileFlag = if (Test-Path $BackupComposeFile) { "1" } else { "0" }
    $hadPreviousConfig = ($null -ne $script:LastDotEnvSignature)
    $sig = "$dotEnvStamp|$cfFileFlag|$backupFileFlag|$($env:KG_API_TOKEN)|$($env:CLOUDFLARE_TUNNEL_TOKEN)|$($env:KG_TOKEN)|$($env:KG_BACKUP_GITHUB_TOKEN)|$($env:KG_BACKUP_REPOS)"
    if (-not $Force.IsPresent -and $sig -eq $script:LastDotEnvSignature) {
        return
    }
    $script:LastDotEnvSignature = $sig

    $serverApiToken = if (-not [string]::IsNullOrWhiteSpace($env:KG_API_TOKEN)) { $env:KG_API_TOKEN.Trim() } else { Read-DotEnvValue -EnvPath $DotEnvPath -Key "KG_API_TOKEN" }
    $cloudflareTunnelToken = if (-not [string]::IsNullOrWhiteSpace($env:CLOUDFLARE_TUNNEL_TOKEN)) { $env:CLOUDFLARE_TUNNEL_TOKEN.Trim() } else { Read-DotEnvValue -EnvPath $DotEnvPath -Key "CLOUDFLARE_TUNNEL_TOKEN" }
    $backupGithubToken = if (-not [string]::IsNullOrWhiteSpace($env:KG_BACKUP_GITHUB_TOKEN)) { $env:KG_BACKUP_GITHUB_TOKEN.Trim() } else { Read-DotEnvValue -EnvPath $DotEnvPath -Key "KG_BACKUP_GITHUB_TOKEN" }
    $backupRepos = if (-not [string]::IsNullOrWhiteSpace($env:KG_BACKUP_REPOS)) { $env:KG_BACKUP_REPOS.Trim() } else { Read-DotEnvValue -EnvPath $DotEnvPath -Key "KG_BACKUP_REPOS" }

    $composeFiles = @("docker-compose.yml")
    if (($cfFileFlag -eq "1") -and (-not [string]::IsNullOrWhiteSpace($cloudflareTunnelToken)) -and (-not [string]::IsNullOrWhiteSpace($serverApiToken))) {
        $composeFiles += "docker-compose.cloudflare.yml"
    }
    if (($backupFileFlag -eq "1") -and (-not [string]::IsNullOrWhiteSpace($backupGithubToken)) -and (-not [string]::IsNullOrWhiteSpace($backupRepos))) {
        $composeFiles += "docker-compose.backup.yml"
    }
    $newComposeBaseArgs = if ($composeFiles.Count -gt 1) {
        "compose " + (($composeFiles | ForEach-Object { "-f $_" }) -join " ")
    } else {
        "compose"
    }
    $newTrayApiToken = if (-not [string]::IsNullOrWhiteSpace($serverApiToken)) {
        $serverApiToken
    } elseif (-not [string]::IsNullOrWhiteSpace($env:KG_TOKEN)) {
        $env:KG_TOKEN.Trim()
    } else {
        $null
    }

    if ($hadPreviousConfig -and $newComposeBaseArgs -ne $script:ComposeBaseArgs) {
        Write-TrayLog "Updated Docker Compose mode from .env: docker $newComposeBaseArgs"
    }
    $script:ComposeBaseArgs = $newComposeBaseArgs
    $script:TrayApiToken = $newTrayApiToken

    $HttpClient.DefaultRequestHeaders.Authorization = $null
    if (-not [string]::IsNullOrWhiteSpace($script:TrayApiToken)) {
        try {
            $HttpClient.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", $script:TrayApiToken)
        } catch {
            Write-TrayLog "Warning: ignoring invalid Bearer token format for tray health client: $($_.Exception.Message)"
            $script:TrayApiToken = $null
        }
    }
}

Sync-TrayEnvConfig -Force

# Mutable UI and async task state
$State = @{
    Busy = $false
    BusyLabel = ""
    ActiveProcess = $null
    ActiveActionName = ""
    QuitAfterAction = $false
    StartupPending = (-not $NoAutoStart.IsPresent)
    StartupStartedAt = Get-Date
    NextDockerProbeAt = Get-Date
    DockerProbeProcess = $null
    HealthTask = $null
    NextHealthCheckAt = Get-Date
    IsHealthy = $false
    LastStatusSummary = "Checking status..."
    LastGraphsText = ""
    LastGraphSeqSignature = ""
    SyncProcess = $null
}

$NotifyIcon = New-Object System.Windows.Forms.NotifyIcon
$NotifyIcon.Icon = $IconAmber.Icon
$NotifyIcon.Visible = $true

function Set-TrayTooltip {
    param([string]$Text)
    # NotifyIcon.Text enforces a strict 63-character maximum in .NET Framework.
    if ($Text.Length -gt 63) {
        $Text = $Text.Substring(0, 60) + "..."
    }
    $NotifyIcon.Text = $Text
}

function Show-TrayBalloon {
    param(
        [string]$Title,
        [string]$Message,
        [System.Windows.Forms.ToolTipIcon]$IconType = [System.Windows.Forms.ToolTipIcon]::Info
    )
    if ([string]::IsNullOrWhiteSpace($Message)) {
        return
    }
    $NotifyIcon.BalloonTipTitle = $Title
    $NotifyIcon.BalloonTipText = $Message
    $NotifyIcon.BalloonTipIcon = $IconType
    $NotifyIcon.ShowBalloonTip(3500)
}

function Set-StartupShortcut {
    param([bool]$Enable)
    if ($Enable) {
        $shell = New-Object -ComObject WScript.Shell
        $shortcut = $shell.CreateShortcut($StartupShortcutPath)
        $shortcut.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
        $shortcut.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$ScriptPath`""
        $shortcut.WorkingDirectory = $RepoRoot
        $shortcut.WindowStyle = 7
        $shortcut.Description = "repo_graphs Knowledge Graph Service Tray"
        $shortcut.Save()
        Write-TrayLog "Enabled Start with Windows shortcut: $StartupShortcutPath"
    } else {
        if (Test-Path $StartupShortcutPath) {
            Remove-Item -Path $StartupShortcutPath -Force
            Write-TrayLog "Removed Start with Windows shortcut: $StartupShortcutPath"
        }
    }
}

# Build context menu
$Menu = New-Object System.Windows.Forms.ContextMenuStrip

$ItemStatus = New-Object System.Windows.Forms.ToolStripMenuItem("Status: Starting...")
$ItemStatus.Enabled = $false

$ItemOpenUi = New-Object System.Windows.Forms.ToolStripMenuItem("Open FalkorDB UI (localhost:3000)")
$ItemCopyMcp = New-Object System.Windows.Forms.ToolStripMenuItem("Copy MCP URL (localhost:8787/mcp)")
$ItemOpenHealth = New-Object System.Windows.Forms.ToolStripMenuItem("Open Health JSON")
$ItemSyncNow = New-Object System.Windows.Forms.ToolStripMenuItem("Sync Registered .kg/ Backups Now")

$ItemTokensMenu = New-Object System.Windows.Forms.ToolStripMenuItem("Tokens")
$ItemRotateApiToken = New-Object System.Windows.Forms.ToolStripMenuItem("Rotate API Token (24h grace)")
$ItemRotateAdminToken = New-Object System.Windows.Forms.ToolStripMenuItem("Rotate Admin Token (24h grace)")
$ItemRotateBothTokens = New-Object System.Windows.Forms.ToolStripMenuItem("Rotate Both Tokens (24h grace)")
$ItemRevokePreviousTokens = New-Object System.Windows.Forms.ToolStripMenuItem("Revoke Previous Tokens Now")
[void]$ItemTokensMenu.DropDownItems.Add($ItemRotateApiToken)
[void]$ItemTokensMenu.DropDownItems.Add($ItemRotateAdminToken)
[void]$ItemTokensMenu.DropDownItems.Add($ItemRotateBothTokens)
[void]$ItemTokensMenu.DropDownItems.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$ItemTokensMenu.DropDownItems.Add($ItemRevokePreviousTokens)

$ItemStart = New-Object System.Windows.Forms.ToolStripMenuItem("Start KG")
$ItemRestart = New-Object System.Windows.Forms.ToolStripMenuItem("Restart KG")
$ItemRebuild = New-Object System.Windows.Forms.ToolStripMenuItem("Rebuild && Restart KG")
$ItemStop = New-Object System.Windows.Forms.ToolStripMenuItem("Stop KG")

$ItemLogs = New-Object System.Windows.Forms.ToolStripMenuItem("View Container Logs")
$ItemTrayLog = New-Object System.Windows.Forms.ToolStripMenuItem("Open Tray Log")
$ItemOpenRepo = New-Object System.Windows.Forms.ToolStripMenuItem("Open Repo Folder")
$ItemAutoStart = New-Object System.Windows.Forms.ToolStripMenuItem("Start with Windows")
$ItemAutoStart.CheckOnClick = $true
$ItemAutoStart.Checked = Test-Path $StartupShortcutPath

$ItemQuitTray = New-Object System.Windows.Forms.ToolStripMenuItem("Quit Tray Only (Keep KG Running)")
$ItemStopAndQuit = New-Object System.Windows.Forms.ToolStripMenuItem("Stop KG && Quit")

[void]$Menu.Items.Add($ItemStatus)
[void]$Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$Menu.Items.Add($ItemOpenUi)
[void]$Menu.Items.Add($ItemCopyMcp)
[void]$Menu.Items.Add($ItemOpenHealth)
[void]$Menu.Items.Add($ItemSyncNow)
[void]$Menu.Items.Add($ItemTokensMenu)
[void]$Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$Menu.Items.Add($ItemStart)
[void]$Menu.Items.Add($ItemRestart)
[void]$Menu.Items.Add($ItemRebuild)
[void]$Menu.Items.Add($ItemStop)
[void]$Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$Menu.Items.Add($ItemLogs)
[void]$Menu.Items.Add($ItemTrayLog)
[void]$Menu.Items.Add($ItemOpenRepo)
[void]$Menu.Items.Add($ItemAutoStart)
[void]$Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$Menu.Items.Add($ItemQuitTray)
[void]$Menu.Items.Add($ItemStopAndQuit)

$NotifyIcon.ContextMenuStrip = $Menu

function Update-UiState {
    if ($State.Busy) {
        $NotifyIcon.Icon = $IconAmber.Icon
        $ItemStatus.Text = "Status: $($State.BusyLabel)"
        Set-TrayTooltip "repo_graphs KG - $($State.BusyLabel)"
    } elseif ($State.StartupPending) {
        $NotifyIcon.Icon = $IconAmber.Icon
        $ItemStatus.Text = "Status: Waiting for Docker Desktop..."
        Set-TrayTooltip "repo_graphs KG - Waiting for Docker..."
    } elseif ($State.IsHealthy) {
        $NotifyIcon.Icon = $IconGreen.Icon
        $suffix = ""
        if ($State.LastGraphsText) {
            $suffix = " ($($State.LastGraphsText))"
        }
        $ItemStatus.Text = "Status: Running$suffix"
        Set-TrayTooltip "repo_graphs KG - Running$suffix"
    } else {
        $NotifyIcon.Icon = $IconRed.Icon
        $ItemStatus.Text = "Status: $($State.LastStatusSummary)"
        Set-TrayTooltip "repo_graphs KG - $($State.LastStatusSummary)"
    }

    $canRunActions = (-not $State.Busy)
    $ItemStart.Enabled = $canRunActions
    $ItemRestart.Enabled = $canRunActions
    $ItemRebuild.Enabled = $canRunActions
    $ItemStop.Enabled = $canRunActions
    $ItemTokensMenu.Enabled = $canRunActions
    $ItemStopAndQuit.Enabled = $canRunActions
}

function Start-HiddenDockerProcess {
    param(
        [string]$DockerArgs,
        [bool]$LogOutput = $true
    )

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "$env:SystemRoot\System32\cmd.exe"
    if ($LogOutput) {
        $psi.Arguments = "/d /s /c `"docker $DockerArgs >> `"$LogFile`" 2>&1`""
    } else {
        $psi.Arguments = "/d /s /c `"docker $DockerArgs >nul 2>&1`""
    }
    $psi.WorkingDirectory = $RepoRoot
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()
    return $proc
}

function Invoke-KgDockerAction {
    param(
        [string]$ActionName,
        [string]$BusyLabel,
        [string]$ComposeSubArgs,
        [bool]$QuitAfter = $false
    )

    if ($State.Busy) {
        return
    }

    Sync-TrayEnvConfig
    $dockerArgs = "$($script:ComposeBaseArgs) $ComposeSubArgs"

    $State.StartupPending = $false
    $State.Busy = $true
    $State.BusyLabel = $BusyLabel
    $State.ActiveActionName = $ActionName
    $State.QuitAfterAction = $QuitAfter

    Write-TrayLog "Running action '$ActionName': docker $dockerArgs"
    try {
        $State.ActiveProcess = Start-HiddenDockerProcess -DockerArgs $dockerArgs -LogOutput $true
    } catch {
        Write-TrayLog "Failed to launch docker for '$ActionName': $($_.Exception.Message)"
        $State.Busy = $false
        $State.BusyLabel = ""
        $State.ActiveProcess = $null
        $State.QuitAfterAction = $false
        Show-TrayBalloon -Title "repo_graphs KG" -Message "Failed to run Docker: $($_.Exception.Message)" -IconType ([System.Windows.Forms.ToolTipIcon]::Error)
    }

    Update-UiState
}

function Resolve-KgCliScript {
    $candidates = @(
        (Join-Path $LogDir "bin\kg.mjs"),
        (Join-Path $RepoRoot "packages\kg-cli\dist\kg.mjs")
    )
    foreach ($candidate in $candidates) {
        if (Test-Path $candidate) {
            return $candidate
        }
    }
    return $null
}

function Start-HiddenKgSyncOnce {
    param([bool]$Notify = $false)
    if ($null -ne $State.SyncProcess) {
        return
    }
    $kgScript = Resolve-KgCliScript
    if ([string]::IsNullOrWhiteSpace($kgScript)) {
        if ($Notify) {
            Show-TrayBalloon -Title "repo_graphs KG" -Message "kg CLI not installed yet. Run install-kg-cli.ps1 first." -IconType ([System.Windows.Forms.ToolTipIcon]::Warning)
        }
        return
    }
    Sync-TrayEnvConfig
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = "$env:SystemRoot\System32\cmd.exe"
        $psi.Arguments = "/d /s /c `"node `"$kgScript`" watch --once --no-update --url http://127.0.0.1:8787 >> `"$LogFile`" 2>&1`""
        $psi.WorkingDirectory = $RepoRoot
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        if (-not [string]::IsNullOrWhiteSpace($script:TrayApiToken)) {
            $psi.EnvironmentVariables["KG_TOKEN"] = $script:TrayApiToken
        }
        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        [void]$proc.Start()
        $State.SyncProcess = $proc
        if ($Notify) {
            Show-TrayBalloon -Title "repo_graphs KG" -Message "Syncing registered .kg/ workspaces..."
        }
    } catch {
        Write-TrayLog "Failed to launch kg watch --once: $($_.Exception.Message)"
    }
}

function Exit-TrayApp {
    $Timer.Stop()
    $Timer.Dispose()

    if ($null -ne $State.DockerProbeProcess) {
        try { $State.DockerProbeProcess.Dispose() } catch { }
        $State.DockerProbeProcess = $null
    }
    if ($null -ne $State.SyncProcess) {
        try { $State.SyncProcess.Dispose() } catch { }
        $State.SyncProcess = $null
    }

    $NotifyIcon.Visible = $false
    $NotifyIcon.Dispose()
    $Menu.Dispose()
    $HttpClient.Dispose()

    foreach ($entry in @($IconGreen, $IconAmber, $IconRed)) {
        try {
            $entry.Icon.Dispose()
            [void][RepoGraphs.NativeIcon]::DestroyIcon($entry.Handle)
        } catch {
            # Best-effort cleanup.
        }
    }

    try {
        $mutex.ReleaseMutex()
    } catch {
        # Ignore if already released.
    }
    $mutex.Dispose()
    [System.Windows.Forms.Application]::Exit()
}

# Menu event handlers
$ItemOpenUi.Add_Click({
    Start-Process $BrowserUrl | Out-Null
})

$ItemCopyMcp.Add_Click({
    [System.Windows.Forms.Clipboard]::SetText($McpUrl)
    Show-TrayBalloon -Title "repo_graphs KG" -Message "Copied MCP URL: $McpUrl"
})

$ItemOpenHealth.Add_Click({
    Start-Process $HealthUrl | Out-Null
})

function New-RandomHexToken {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    } finally {
        $rng.Dispose()
    }
    return ($bytes | ForEach-Object { "{0:x2}" -f $_ }) -join ""
}

function Set-DotEnvValues {
    param(
        [string]$EnvPath,
        [hashtable]$Updates
    )

    $lines = if (Test-Path $EnvPath) { @(Get-Content -Path $EnvPath -ErrorAction SilentlyContinue) } else { @() }
    $seen = @{}
    $nextLines = New-Object System.Collections.Generic.List[string]
    foreach ($line in $lines) {
        if ($line -match '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=') {
            $k = $Matches[1]
            if ($Updates.ContainsKey($k)) {
                $seen[$k] = $true
                $nextLines.Add("$k=$($Updates[$k])")
                continue
            }
        }
        $nextLines.Add($line)
    }
    foreach ($k in $Updates.Keys) {
        if (-not $seen.ContainsKey($k)) {
            $nextLines.Add("$k=$($Updates[$k])")
        }
    }
    Set-Content -Path $EnvPath -Value $nextLines -Encoding UTF8
}

function Invoke-TrayTokenRotation {
    param(
        [ValidateSet("api", "admin", "both")]
        [string]$Target,
        [switch]$RevokePreviousOnly
    )

    if ($State.Busy) {
        Show-TrayBalloon -Title "repo_graphs KG" -Message "Another action is already running ($($State.BusyLabel))."
        return
    }

    $prompt = if ($RevokePreviousOnly.IsPresent) {
        "Immediately revoke all previous grace-period tokens in .env and restart kg-mcp?"
    } else {
        "Rotate KG '$Target' token(s) in .env with a 24-hour grace period and restart kg-mcp?"
    }
    $confirm = [System.Windows.Forms.MessageBox]::Show(
        $prompt,
        "repo_graphs KG - Token Rotation",
        [System.Windows.Forms.MessageBoxButtons]::YesNo,
        [System.Windows.Forms.MessageBoxIcon]::Question
    )
    if ($confirm -ne [System.Windows.Forms.DialogResult]::Yes) {
        return
    }

    $updates = @{}
    $newApiToken = $null
    $newAdminToken = $null
    $expiresAt = (Get-Date).ToUniversalTime().AddHours(24).ToString("o")

    if ($RevokePreviousOnly.IsPresent) {
        $updates["KG_API_TOKEN_PREVIOUS"] = ""
        $updates["KG_API_TOKEN_PREVIOUS_EXPIRES_AT"] = ""
        $updates["KG_ADMIN_TOKEN_PREVIOUS"] = ""
        $updates["KG_ADMIN_TOKEN_PREVIOUS_EXPIRES_AT"] = ""
    } else {
        if ($Target -eq "api" -or $Target -eq "both") {
            $oldApi = Read-DotEnvValue -EnvPath $DotEnvPath -Key "KG_API_TOKEN"
            $newApiToken = New-RandomHexToken
            $updates["KG_API_TOKEN"] = $newApiToken
            if (-not [string]::IsNullOrWhiteSpace($oldApi)) {
                $updates["KG_API_TOKEN_PREVIOUS"] = $oldApi
                $updates["KG_API_TOKEN_PREVIOUS_EXPIRES_AT"] = $expiresAt
            }
        }
        if ($Target -eq "admin" -or $Target -eq "both") {
            $oldAdmin = Read-DotEnvValue -EnvPath $DotEnvPath -Key "KG_ADMIN_TOKEN"
            $newAdminToken = New-RandomHexToken
            $updates["KG_ADMIN_TOKEN"] = $newAdminToken
            if (-not [string]::IsNullOrWhiteSpace($oldAdmin)) {
                $updates["KG_ADMIN_TOKEN_PREVIOUS"] = $oldAdmin
                $updates["KG_ADMIN_TOKEN_PREVIOUS_EXPIRES_AT"] = $expiresAt
            }
        }
    }

    try {
        Set-DotEnvValues -EnvPath $DotEnvPath -Updates $updates
        if ($newApiToken) {
            [Environment]::SetEnvironmentVariable("KG_TOKEN", $newApiToken, "User")
            $env:KG_TOKEN = $newApiToken
            $env:KG_API_TOKEN = $newApiToken
        }
        if ($newAdminToken) {
            $env:KG_ADMIN_TOKEN = $newAdminToken
        }
        Sync-TrayEnvConfig -Force
        Write-TrayLog "Updated KG tokens in .env (target=$Target, revokePreviousOnly=$($RevokePreviousOnly.IsPresent))"
    } catch {
        Write-TrayLog "Token rotation failed: $($_.Exception.Message)"
        Show-TrayBalloon -Title "repo_graphs KG" -Message "Token rotation failed: $($_.Exception.Message)" -IconType ([System.Windows.Forms.ToolTipIcon]::Error)
        return
    }

    if ($newApiToken -and -not $newAdminToken) {
        [System.Windows.Forms.Clipboard]::SetText($newApiToken)
        Show-TrayBalloon -Title "repo_graphs KG" -Message "Rotated API token (24h grace). Updated User KG_TOKEN, copied new token to clipboard, and restarting kg-mcp."
    } elseif ($newAdminToken -and -not $newApiToken) {
        [System.Windows.Forms.Clipboard]::SetText($newAdminToken)
        Show-TrayBalloon -Title "repo_graphs KG" -Message "Rotated Admin token (24h grace). Copied new token to clipboard and restarting kg-mcp."
    } elseif ($newApiToken -and $newAdminToken) {
        [System.Windows.Forms.Clipboard]::SetText($newApiToken)
        Show-TrayBalloon -Title "repo_graphs KG" -Message "Rotated API & Admin tokens (24h grace). Updated User KG_TOKEN, copied new API token to clipboard, and restarting kg-mcp."
    } else {
        Show-TrayBalloon -Title "repo_graphs KG" -Message "Revoked previous tokens in .env and restarting kg-mcp."
    }

    Invoke-KgDockerAction -ActionName "Apply Rotated Tokens" -BusyLabel "Applying rotated tokens..." -ComposeSubArgs "up -d kg-mcp"
}

$ItemRotateApiToken.Add_Click({
    Invoke-TrayTokenRotation -Target "api"
})

$ItemRotateAdminToken.Add_Click({
    Invoke-TrayTokenRotation -Target "admin"
})

$ItemRotateBothTokens.Add_Click({
    Invoke-TrayTokenRotation -Target "both"
})

$ItemRevokePreviousTokens.Add_Click({
    Invoke-TrayTokenRotation -Target "both" -RevokePreviousOnly
})

$ItemSyncNow.Add_Click({
    Start-HiddenKgSyncOnce -Notify $true
})

$ItemStart.Add_Click({
    Invoke-KgDockerAction -ActionName "Start KG" -BusyLabel "Starting KG..." -ComposeSubArgs "up -d --remove-orphans"
})

$ItemRestart.Add_Click({
    Invoke-KgDockerAction -ActionName "Restart KG" -BusyLabel "Restarting KG..." -ComposeSubArgs "restart"
})

$ItemRebuild.Add_Click({
    Invoke-KgDockerAction -ActionName "Rebuild & Restart KG" -BusyLabel "Rebuilding KG..." -ComposeSubArgs "up -d --build --remove-orphans"
})

$ItemStop.Add_Click({
    Invoke-KgDockerAction -ActionName "Stop KG" -BusyLabel "Stopping KG..." -ComposeSubArgs "stop"
})

$ItemLogs.Add_Click({
    Sync-TrayEnvConfig
    Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -WorkingDirectory $RepoRoot -ArgumentList "/k docker $($script:ComposeBaseArgs) logs -f --tail=100" | Out-Null
})

$ItemTrayLog.Add_Click({
    if (-not (Test-Path $LogFile)) {
        Write-TrayLog "Tray log initialized."
    }
    Start-Process -FilePath "notepad.exe" -ArgumentList "`"$LogFile`"" | Out-Null
})

$ItemOpenRepo.Add_Click({
    Start-Process -FilePath "explorer.exe" -ArgumentList "`"$RepoRoot`"" | Out-Null
})

$ItemAutoStart.Add_Click({
    try {
        Set-StartupShortcut -Enable $ItemAutoStart.Checked
    } catch {
        $ItemAutoStart.Checked = Test-Path $StartupShortcutPath
        Show-TrayBalloon -Title "repo_graphs KG" -Message "Could not update Startup shortcut: $($_.Exception.Message)" -IconType ([System.Windows.Forms.ToolTipIcon]::Error)
    }
})

$ItemQuitTray.Add_Click({
    Write-TrayLog "Exiting tray only (leaving KG containers as-is)."
    Exit-TrayApp
})

$ItemStopAndQuit.Add_Click({
    Invoke-KgDockerAction -ActionName "Stop KG & Quit" -BusyLabel "Stopping KG..." -ComposeSubArgs "stop" -QuitAfter $true
})

$NotifyIcon.Add_DoubleClick({
    if ($State.IsHealthy) {
        Start-Process $BrowserUrl | Out-Null
    } else {
        Show-TrayBalloon -Title "repo_graphs KG" -Message $ItemStatus.Text
    }
})

# Main non-blocking WinForms timer (500ms tick)
$Timer = New-Object System.Windows.Forms.Timer
$Timer.Interval = 500
$Timer.Add_Tick({
    $now = Get-Date

    # 1. Check active docker compose action
    if ($State.Busy -and $null -ne $State.ActiveProcess) {
        if ($State.ActiveProcess.HasExited) {
            $exitCode = $State.ActiveProcess.ExitCode
            $actionName = $State.ActiveActionName
            $shouldQuit = $State.QuitAfterAction

            $State.ActiveProcess.Dispose()
            $State.ActiveProcess = $null
            $State.Busy = $false
            $State.BusyLabel = ""
            $State.ActiveActionName = ""
            $State.QuitAfterAction = $false

            Write-TrayLog "Action '$actionName' exited with code $exitCode"

            if ($shouldQuit) {
                Exit-TrayApp
                return
            }

            if ($exitCode -ne 0) {
                $State.IsHealthy = $false
                $State.LastStatusSummary = "Error (check Tray Log)"
                Show-TrayBalloon -Title "repo_graphs KG" -Message "'$actionName' failed (exit $exitCode). Is Docker Desktop running? Check Open Tray Log for details." -IconType ([System.Windows.Forms.ToolTipIcon]::Warning)
            } elseif ($actionName -eq "Stop KG") {
                $State.IsHealthy = $false
                $State.LastStatusSummary = "Stopped"
            }

            # Trigger an immediate health poll next tick
            $State.NextHealthCheckAt = $now
            Update-UiState
        }
        return
    }

    # 2. Startup wait loop for Docker Desktop (non-blocking)
    if ($State.StartupPending) {
        if ($null -ne $State.DockerProbeProcess) {
            if ($State.DockerProbeProcess.HasExited) {
                $probeCode = $State.DockerProbeProcess.ExitCode
                $State.DockerProbeProcess.Dispose()
                $State.DockerProbeProcess = $null

                if ($probeCode -eq 0) {
                    $State.StartupPending = $false
                    if ($Build.IsPresent) {
                        Invoke-KgDockerAction -ActionName "Startup Build & Start" -BusyLabel "Building & starting KG..." -ComposeSubArgs "up -d --build --remove-orphans"
                    } else {
                        Invoke-KgDockerAction -ActionName "Startup Start" -BusyLabel "Starting KG..." -ComposeSubArgs "up -d --remove-orphans"
                    }
                    return
                }

                $elapsed = ($now - $State.StartupStartedAt).TotalSeconds
                if ($elapsed -ge $WaitForDockerSeconds) {
                    $State.StartupPending = $false
                    $State.IsHealthy = $false
                    $State.LastStatusSummary = "Docker not running"
                    Write-TrayLog "Docker Desktop did not become ready within $WaitForDockerSeconds seconds."
                    Show-TrayBalloon -Title "repo_graphs KG" -Message "Docker Desktop is not running yet. Start Docker Desktop, then right-click this icon and choose Start KG." -IconType ([System.Windows.Forms.ToolTipIcon]::Warning)
                    Update-UiState
                    return
                }

                $State.NextDockerProbeAt = $now.AddSeconds(3)
                Update-UiState
            }
            return
        }

        if ($now -ge $State.NextDockerProbeAt) {
            try {
                $State.DockerProbeProcess = Start-HiddenDockerProcess -DockerArgs "info" -LogOutput $false
            } catch {
                $State.StartupPending = $false
                $State.LastStatusSummary = "Docker CLI not found"
                Write-TrayLog "Failed to run 'docker info': $($_.Exception.Message)"
                Update-UiState
            }
        }
        return
    }

    # 2b. Reap completed background .kg/ sync process
    if ($null -ne $State.SyncProcess) {
        if ($State.SyncProcess.HasExited) {
            try { $State.SyncProcess.Dispose() } catch { }
            $State.SyncProcess = $null
        }
    }

    # 3. Non-blocking HTTP health poll
    if ($null -ne $State.HealthTask) {
        if ($State.HealthTask.IsCompleted) {
            $task = $State.HealthTask
            $State.HealthTask = $null
            $State.NextHealthCheckAt = $now.AddSeconds(5)

            if ($task.IsFaulted -or $task.IsCanceled) {
                # Touch Exception property to observe any fault cleanly.
                $null = $task.Exception
                $State.IsHealthy = $false
                $State.LastGraphsText = ""
                $State.LastStatusSummary = "Stopped"
            } else {
                $resp = $task.Result
                try {
                    if ($resp.IsSuccessStatusCode) {
                        $body = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                        $parsed = $body | ConvertFrom-Json
                        if ($parsed.PSObject.Properties["status"] -and $parsed.status -eq "ok") {
                            $authMismatch = ($parsed.PSObject.Properties["auth_required"] -and $parsed.auth_required -eq $true -and (-not $parsed.PSObject.Properties["graphs"] -or $null -eq $parsed.graphs))
                            if ($authMismatch) {
                                $State.IsHealthy = $false
                                $State.LastGraphsText = ""
                                $State.LastStatusSummary = "Auth token mismatch"
                            } else {
                                $State.IsHealthy = $true
                                $graphNames = @()
                                $seqParts = @()
                                if ($parsed.PSObject.Properties["graphs"] -and $null -ne $parsed.graphs) {
                                    foreach ($entry in @($parsed.graphs)) {
                                        if ($entry -is [string] -and -not [string]::IsNullOrWhiteSpace($entry)) {
                                            $graphNames += $entry
                                        } elseif ($null -ne $entry -and $entry.PSObject.Properties["graph"] -and -not [string]::IsNullOrWhiteSpace("$($entry.graph)")) {
                                            $gName = "$($entry.graph)"
                                            $graphNames += $gName
                                            $gSeq = ""
                                            if ($entry.PSObject.Properties["log_events"] -and $null -ne $entry.log_events) {
                                                $gSeq = "$($entry.log_events)"
                                            }
                                            $seqParts += "$gName=$gSeq"
                                        }
                                    }
                                }
                                if ($graphNames.Count -gt 0) {
                                    $State.LastGraphsText = ($graphNames -join ", ")
                                } elseif ($parsed.PSObject.Properties["default_graph"] -and -not [string]::IsNullOrWhiteSpace("$($parsed.default_graph)")) {
                                    $State.LastGraphsText = "$($parsed.default_graph)"
                                } else {
                                    $State.LastGraphsText = ""
                                }
                                $State.LastStatusSummary = "Running"
                                $seqSignature = ($seqParts -join ",")
                                if (-not [string]::IsNullOrWhiteSpace($seqSignature) -and $seqSignature -ne $State.LastGraphSeqSignature) {
                                    $State.LastGraphSeqSignature = $seqSignature
                                    Start-HiddenKgSyncOnce -Notify $false
                                }
                            }
                        } else {
                            $State.IsHealthy = $false
                            $State.LastGraphsText = ""
                            $State.LastStatusSummary = "Degraded"
                        }
                    } else {
                        $State.IsHealthy = $false
                        $State.LastGraphsText = ""
                        $State.LastStatusSummary = "Unhealthy (HTTP $([int]$resp.StatusCode))"
                    }
                } catch {
                    $State.IsHealthy = $false
                    $State.LastGraphsText = ""
                    $State.LastStatusSummary = "Unhealthy"
                } finally {
                    $resp.Dispose()
                }
            }

            Update-UiState
        }
        return
    }

    if ($now -ge $State.NextHealthCheckAt) {
        try {
            Sync-TrayEnvConfig
            $State.HealthTask = $HttpClient.GetAsync($HealthUrl)
        } catch {
            $State.HealthTask = $null
            $State.NextHealthCheckAt = $now.AddSeconds(5)
        }
    }
})

Write-TrayLog "Tray controller started (RepoRoot=$RepoRoot, NoAutoStart=$($NoAutoStart.IsPresent), Build=$($Build.IsPresent))"
Update-UiState
$Timer.Start()

[System.Windows.Forms.Application]::Run()
