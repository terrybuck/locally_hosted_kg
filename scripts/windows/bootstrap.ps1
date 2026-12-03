<#
.SYNOPSIS
    One-shot Windows installer and updater for the locally_hosted_kg Knowledge Graph service.

.DESCRIPTION
    Intended to be run directly from PowerShell without manually cloning the repository:

        irm https://raw.githubusercontent.com/terrybuck/locally_hosted_kg/main/scripts/windows/bootstrap.ps1 | iex

    Downloads (or safely updates) the repository into %LOCALAPPDATA%\repo_graphs\repo
    using public HTTPS (`git clone` or GitHub archive zipball; also uses authenticated `gh`
    if installed for private forks), installs Start Menu and Windows Startup shortcuts,
    launches the system tray controller, and installs `kg` + global skill.

    Optional environment variable overrides:
      $env:KG_REPO        = "owner/repo"           (default: terrybuck/locally_hosted_kg)
      $env:KG_BRANCH      = "main"                 (default: main)
      $env:KG_INSTALL_DIR = "C:\path\to\install"   (default: %LOCALAPPDATA%\repo_graphs\repo)
      $env:KG_SKILL_DIR   = "C:\path\to\skill"     (default: %USERPROFILE%\.gemini\antigravity\skills\knowledge-graph-cli)
      $env:KG_NO_STARTUP  = "1"                    (skip Windows Startup shortcut)
      $env:KG_NO_LAUNCH   = "1"                    (install only, do not launch tray now)
#>

function Install-RepoGraphsKg {
    Set-StrictMode -Version Latest
    $ErrorActionPreference = "Stop"

    # Enable TLS 1.2 on Windows PowerShell 5.1 (GitHub rejects TLS 1.0/1.1) and avoid slow PS 5.1 progress bars.
    if ($PSVersionTable.PSVersion.Major -lt 6 -and ([int][Net.ServicePointManager]::SecurityProtocol -ne 0)) {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    }
    $ProgressPreference = "SilentlyContinue"

    $repo = if (-not [string]::IsNullOrWhiteSpace($env:KG_REPO)) { $env:KG_REPO.Trim() } else { "terrybuck/locally_hosted_kg" }
    $branch = if (-not [string]::IsNullOrWhiteSpace($env:KG_BRANCH)) { $env:KG_BRANCH.Trim() } else { "main" }
    $installDir = if (-not [string]::IsNullOrWhiteSpace($env:KG_INSTALL_DIR)) {
        $env:KG_INSTALL_DIR.Trim()
    } else {
        Join-Path $env:LOCALAPPDATA "repo_graphs\repo"
    }
    $installDir = $installDir.TrimEnd('\', '/')
    $noStartup = ($env:KG_NO_STARTUP -eq "1" -or $env:KG_NO_STARTUP -eq "true")
    $noLaunch = ($env:KG_NO_LAUNCH -eq "1" -or $env:KG_NO_LAUNCH -eq "true")

    Write-Host ""
    Write-Host "=== locally_hosted_kg Knowledge Graph - Windows 1-Shot Installer ===" -ForegroundColor Cyan

    # 1. Check optional GitHub CLI authentication quietly (not required for public repos; used for private forks)
    $hasGhAuth = $false
    if (Get-Command gh -ErrorAction SilentlyContinue) {
        $prevGhEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & gh auth status *> $null
            if ($LASTEXITCODE -eq 0) {
                $hasGhAuth = $true
            }
        } finally {
            $ErrorActionPreference = $prevGhEap
        }
    }

    # 2. Check Docker availability (warn, do not block installing files/shortcuts)
    $hasDocker = $null -ne (Get-Command docker -ErrorAction SilentlyContinue)
    if (-not $hasDocker) {
        Write-Warning "Docker CLI was not found on PATH. Install Docker Desktop (winget install Docker.DockerDesktop) before starting the KG."
    }

    $hasGit = $null -ne (Get-Command git -ErrorAction SilentlyContinue)

    function Normalize-RepoSlugFromUrl {
        param([string]$RemoteUrl)
        if ([string]::IsNullOrWhiteSpace($RemoteUrl)) { return "" }
        $trimmed = $RemoteUrl.Trim()
        if ($trimmed -match 'github\.com[:/]([^/]+/[^/]+?)(?:\.git)?/?$') {
            return $Matches[1].ToLowerInvariant()
        }
        return ""
    }

    function Stop-ExistingKgTray {
        try {
            $existingTrayProcs = @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" -ErrorAction SilentlyContinue |
                Where-Object { $_.CommandLine -and $_.CommandLine -like "*kg-tray.ps1*" -and $_.ProcessId -ne $PID })
            foreach ($tp in $existingTrayProcs) {
                Write-Host "Stopping existing KG tray instance (PID $($tp.ProcessId)) before updating..." -ForegroundColor Cyan
                Stop-Process -Id $tp.ProcessId -Force -ErrorAction SilentlyContinue
            }
            if ($existingTrayProcs.Count -gt 0) {
                Start-Sleep -Milliseconds 600
            }
        } catch {
            # Best-effort only; tray mutex still prevents duplicate icons.
        }
    }

    function Backup-UserDataDirs {
        param(
            [string]$TargetDir,
            [string]$BackupRoot
        )
        $preserved = @()
        foreach ($sub in @("graphs", ".kg")) {
            $src = Join-Path $TargetDir $sub
            if (Test-Path $src) {
                $dst = Join-Path $BackupRoot $sub
                Copy-Item -Path $src -Destination $dst -Recurse -Force
                $preserved += $sub
            }
        }
        return $preserved
    }

    function Restore-UserDataDirs {
        param(
            [string]$TargetDir,
            [string]$BackupRoot,
            [string[]]$PreservedDirs
        )
        foreach ($sub in $PreservedDirs) {
            $src = Join-Path $BackupRoot $sub
            $dst = Join-Path $TargetDir $sub
            if (Test-Path $src) {
                if (Test-Path $dst) {
                    Remove-Item -Path $dst -Recurse -Force
                }
                Copy-Item -Path $src -Destination $dst -Recurse -Force
            }
        }
    }

    function Install-FromZipball {
        param(
            [string]$TargetDir,
            [string]$RepoSlug,
            [string]$BranchName,
            [bool]$UseGhAuth
        )

        $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("repo_graphs_install_" + [Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
        $zipPath = Join-Path $tempRoot "repo.zip"
        $extractDir = Join-Path $tempRoot "extract"
        $dataBackup = Join-Path $tempRoot "data_backup"
        New-Item -ItemType Directory -Path $dataBackup -Force | Out-Null

        try {
            $downloaded = $false
            $publicZipUrl = "https://github.com/$RepoSlug/archive/refs/heads/$BranchName.zip"
            Write-Host "Downloading $RepoSlug ($BranchName) archive..." -ForegroundColor Cyan
            try {
                Invoke-WebRequest -Uri $publicZipUrl -OutFile $zipPath -TimeoutSec 60 -UseBasicParsing
                if ((Test-Path $zipPath) -and ((Get-Item $zipPath).Length -gt 0)) {
                    $downloaded = $true
                }
            } catch {
                if (Test-Path $zipPath) { Remove-Item -Path $zipPath -Force -ErrorAction SilentlyContinue }
            }

            if (-not $downloaded -and $UseGhAuth) {
                Write-Host "Falling back to authenticated gh archive download..." -ForegroundColor Cyan
                # Use cmd.exe redirection to avoid PowerShell 5.1 text-encoding corruption of binary stdout.
                $dlProc = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" `
                    -ArgumentList "/d /s /c `"gh api repos/$RepoSlug/zipball/$BranchName > `"$zipPath`"`"" `
                    -NoNewWindow -Wait -PassThru
                if ($dlProc.ExitCode -eq 0 -and (Test-Path $zipPath) -and ((Get-Item $zipPath).Length -gt 0)) {
                    $downloaded = $true
                }
            }

            if (-not $downloaded) {
                throw "Failed to download repository archive from $publicZipUrl (if $RepoSlug is private, install & authenticate GitHub CLI with 'gh auth login')."
            }

            Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
            $extractedDirs = @(Get-ChildItem -Path $extractDir -Directory)
            if ($extractedDirs.Count -lt 1) {
                throw "Downloaded archive did not contain a repository root directory."
            }
            $sourceDir = $extractedDirs[0].FullName

            $preserved = @(Backup-UserDataDirs -TargetDir $TargetDir -BackupRoot $dataBackup)
            if ($preserved.Count -gt 0) {
                Write-Host ("Preserving existing local directories: " + ($preserved -join ", ")) -ForegroundColor Yellow
            }

            $parentDir = Split-Path -Parent $TargetDir
            if (-not (Test-Path $parentDir)) {
                New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
            }

            if (Test-Path $TargetDir) {
                Remove-Item -Path $TargetDir -Recurse -Force
            }
            Copy-Item -Path $sourceDir -Destination $TargetDir -Recurse -Force
            Restore-UserDataDirs -TargetDir $TargetDir -BackupRoot $dataBackup -PreservedDirs $preserved
        } finally {
            if (Test-Path $tempRoot) {
                Remove-Item -Path $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    function Clone-FreshRepository {
        param(
            [string]$TargetDir,
            [string]$RepoSlug,
            [string]$BranchName,
            [bool]$UseGhAuth
        )
        $parentDir = Split-Path -Parent $TargetDir
        if (-not (Test-Path $parentDir)) {
            New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
        }
        $cloned = $false
        if ($UseGhAuth) {
            Write-Host "Cloning $RepoSlug ($BranchName) into $TargetDir via gh..." -ForegroundColor Cyan
            & gh repo clone $RepoSlug $TargetDir -- --branch $BranchName
            if ($LASTEXITCODE -eq 0) {
                $cloned = $true
            } else {
                Write-Warning "gh repo clone failed (exit $LASTEXITCODE); retrying via public HTTPS git clone..."
                if (Test-Path $TargetDir) { Remove-Item -Path $TargetDir -Recurse -Force -ErrorAction SilentlyContinue }
            }
        }
        if (-not $cloned) {
            $cloneUrl = "https://github.com/$RepoSlug.git"
            Write-Host "Cloning $cloneUrl ($BranchName) into $TargetDir..." -ForegroundColor Cyan
            & git clone --branch $BranchName $cloneUrl $TargetDir
            if ($LASTEXITCODE -eq 0) {
                $cloned = $true
            }
        }
        return $cloned
    }

    # Stop any running older tray instance BEFORE modifying/replacing $installDir so it doesn't hold a directory lock.
    Stop-ExistingKgTray

    # 3. Clone, pull, migrate, or extract the repository into the managed install directory
    $isGitRepo = Test-Path (Join-Path $installDir ".git")
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        if ($isGitRepo -and $hasGit) {
            Write-Host "Existing installation found at $installDir" -ForegroundColor Cyan
            $trackedDirty = @(& git -C $installDir status --porcelain --untracked-files=no)
            $statusExit = $LASTEXITCODE
            $nonGraphDirty = @($trackedDirty | Where-Object {
                if (-not $_ -or $_.Length -lt 4) { return $false }
                $rel = $_.Substring(3).Trim().Trim('"')
                return ($rel -notlike "graphs/*") -and ($rel -notlike ".kg/*")
            })
            $originUrl = (& git -C $installDir remote get-url origin 2>$null)
            $originSlug = Normalize-RepoSlugFromUrl -RemoteUrl ($originUrl | Select-Object -First 1)
            $repoMatches = ($originSlug -eq $repo.ToLowerInvariant())

            if ($statusExit -ne 0 -or $nonGraphDirty.Count -gt 0) {
                Write-Warning "Local changes detected in $installDir outside graphs/ and .kg/. Skipping update to preserve your edits."
            } elseif (-not $repoMatches) {
                Write-Host "Migrating managed installation from '$originSlug' to '$repo' ($branch) while preserving graphs/ and .kg/..." -ForegroundColor Yellow
                $migBackup = Join-Path ([System.IO.Path]::GetTempPath()) ("repo_graphs_mig_" + [Guid]::NewGuid().ToString("N"))
                New-Item -ItemType Directory -Path $migBackup -Force | Out-Null
                try {
                    $preserved = @(Backup-UserDataDirs -TargetDir $installDir -BackupRoot $migBackup)
                    Remove-Item -Path $installDir -Recurse -Force
                    $cloned = Clone-FreshRepository -TargetDir $installDir -RepoSlug $repo -BranchName $branch -UseGhAuth $hasGhAuth
                    if (-not $cloned) {
                        Write-Warning "git clone failed during migration; falling back to zipball download..."
                        $ErrorActionPreference = "Stop"
                        Install-FromZipball -TargetDir $installDir -RepoSlug $repo -BranchName $branch -UseGhAuth $hasGhAuth
                    }
                    Restore-UserDataDirs -TargetDir $installDir -BackupRoot $migBackup -PreservedDirs $preserved
                } finally {
                    if (Test-Path $migBackup) { Remove-Item -Path $migBackup -Recurse -Force -ErrorAction SilentlyContinue }
                }
            } else {
                $currentBranch = (& git -C $installDir rev-parse --abbrev-ref HEAD 2>$null | Select-Object -First 1)
                if ($currentBranch -and $currentBranch.Trim() -ne $branch) {
                    Write-Host "Switching branch to $branch..." -ForegroundColor Cyan
                    & git -C $installDir fetch origin $branch
                    & git -C $installDir checkout $branch
                }
                Write-Host "Updating repository via git pull --ff-only..." -ForegroundColor Cyan
                & git -C $installDir pull --ff-only
                if ($LASTEXITCODE -ne 0) {
                    Write-Warning "git pull did not complete cleanly (exit $LASTEXITCODE). Continuing with existing local files."
                }
            }
        } elseif (-not (Test-Path $installDir) -and $hasGit) {
            $cloned = Clone-FreshRepository -TargetDir $installDir -RepoSlug $repo -BranchName $branch -UseGhAuth $hasGhAuth
            if (-not $cloned) {
                Write-Warning "git clone failed; falling back to zipball download..."
                $ErrorActionPreference = "Stop"
                Install-FromZipball -TargetDir $installDir -RepoSlug $repo -BranchName $branch -UseGhAuth $hasGhAuth
            }
        } else {
            $ErrorActionPreference = "Stop"
            Install-FromZipball -TargetDir $installDir -RepoSlug $repo -BranchName $branch -UseGhAuth $hasGhAuth
        }
    } finally {
        $ErrorActionPreference = $prevEap
    }

    $installerScript = Join-Path $installDir "scripts\windows\install-windows-tray.ps1"
    if (-not (Test-Path $installerScript)) {
        throw "Installation incomplete: could not find $installerScript"
    }

    function Read-BootstrapDotEnvValue {
        param([string]$EnvPath, [string]$Key)
        if (-not (Test-Path $EnvPath)) { return $null }
        $result = $null
        foreach ($line in Get-Content -Path $EnvPath -ErrorAction SilentlyContinue) {
            $trimmed = $line.Trim()
            if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
            if ($trimmed -match '^export\s+(.+)$') { $trimmed = $Matches[1].Trim() }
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

    $dotEnvPath = Join-Path $installDir ".env"
    $serverApiToken = if (-not [string]::IsNullOrWhiteSpace($env:KG_API_TOKEN)) { $env:KG_API_TOKEN.Trim() } else { Read-BootstrapDotEnvValue -EnvPath $dotEnvPath -Key "KG_API_TOKEN" }
    $cfTunnelToken = if (-not [string]::IsNullOrWhiteSpace($env:CLOUDFLARE_TUNNEL_TOKEN)) { $env:CLOUDFLARE_TUNNEL_TOKEN.Trim() } else { Read-BootstrapDotEnvValue -EnvPath $dotEnvPath -Key "CLOUDFLARE_TUNNEL_TOKEN" }

    # 4. Build and start the KG Docker stack synchronously when Docker Desktop is running
    $dockerBuilt = $false
    if (-not $noLaunch -and $hasDocker) {
        $composeFile = Join-Path $installDir "docker-compose.yml"
        $cfComposeFile = Join-Path $installDir "docker-compose.cloudflare.yml"
        $composeFiles = @("-f", $composeFile)
        if ((Test-Path $cfComposeFile) -and (-not [string]::IsNullOrWhiteSpace($serverApiToken)) -and (-not [string]::IsNullOrWhiteSpace($cfTunnelToken))) {
            $composeFiles += @("-f", $cfComposeFile)
        }
        $prevDockerEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $null = & docker info --format "{{.ServerVersion}}" 2>$null
            if ($LASTEXITCODE -eq 0 -and (Test-Path $composeFile)) {
                Write-Host "Building and starting KG Docker stack (docker compose up -d --build --remove-orphans)..." -ForegroundColor Cyan
                & docker compose @composeFiles up -d --build --remove-orphans
                if ($LASTEXITCODE -eq 0) {
                    $dockerBuilt = $true
                } else {
                    Write-Warning "docker compose up -d --build exited with code $LASTEXITCODE; the tray app will retry."
                }
            }
        } catch {
            Write-Warning "Could not reach Docker daemon yet; the tray app will start and build the KG once Docker Desktop is ready."
        } finally {
            $ErrorActionPreference = $prevDockerEap
        }
    }

    # 5. Install Start Menu + optional Windows Startup shortcuts and launch the tray app.
    # Run in a child PowerShell with -ExecutionPolicy Bypass so this works even on PCs with
    # the default Restricted ExecutionPolicy.
    $psArgs = "-NoProfile -ExecutionPolicy Bypass -File `"$installerScript`""
    if (-not $noStartup) {
        $psArgs = "$psArgs -Startup"
    }
    if (-not $noLaunch) {
        $psArgs = "$psArgs -Launch"
        if (-not $dockerBuilt) {
            $psArgs = "$psArgs -Build"
        }
    }

    $instProc = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" `
        -ArgumentList $psArgs `
        -NoNewWindow -Wait -PassThru
    if ($instProc.ExitCode -ne 0) {
        throw "Shortcut installation failed with exit code $($instProc.ExitCode)."
    }

    # 6. Install the global Antigravity skill and self-updating `kg` CLI on User PATH.
    $cliInstallerScript = Join-Path $installDir "scripts\windows\install-kg-cli.ps1"
    if (Test-Path $cliInstallerScript) {
        $waitSec = if ($hasDocker -and -not $noLaunch) { 180 } else { 0 }
        $cliArgs = "-NoProfile -ExecutionPolicy Bypass -File `"$cliInstallerScript`" -WaitSeconds $waitSec"
        $prevKgToken = $env:KG_TOKEN
        try {
            if ([string]::IsNullOrWhiteSpace($env:KG_TOKEN) -and (-not [string]::IsNullOrWhiteSpace($serverApiToken))) {
                $env:KG_TOKEN = $serverApiToken
            }
            $cliProc = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" `
                -ArgumentList $cliArgs `
                -NoNewWindow -Wait -PassThru
            if ($cliProc.ExitCode -ne 0) {
                Write-Warning "kg CLI was not installed yet (KG container may still be starting). Once healthy, run: powershell -ExecutionPolicy Bypass -File `"$cliInstallerScript`" -WaitSeconds 60"
            }
        } finally {
            if ($null -eq $prevKgToken) {
                Remove-Item Env:\KG_TOKEN -ErrorAction SilentlyContinue
            } else {
                $env:KG_TOKEN = $prevKgToken
            }
        }
    }

    $skillDir = if (-not [string]::IsNullOrWhiteSpace($env:KG_SKILL_DIR)) {
        $env:KG_SKILL_DIR.Trim()
    } else {
        Join-Path $env:USERPROFILE ".gemini\antigravity\skills\knowledge-graph-cli"
    }
    $skillPath = Join-Path $skillDir "SKILL.md"
    $binDir = Join-Path $env:LOCALAPPDATA "repo_graphs\bin"

    Write-Host ""
    Write-Host "Install location : $installDir" -ForegroundColor Green
    Write-Host "CLI bin dir      : $binDir" -ForegroundColor Green
    Write-Host "Skill file       : $skillPath" -ForegroundColor Green
    Write-Host "MCP endpoint     : http://127.0.0.1:8787/mcp" -ForegroundColor Green
    Write-Host "Health endpoint  : http://127.0.0.1:8787/health" -ForegroundColor Green
    Write-Host "CLI bundle       : http://127.0.0.1:8787/cli/kg.mjs" -ForegroundColor Green
    Write-Host "FalkorDB UI      : http://127.0.0.1:3000" -ForegroundColor Green
    Write-Host ""
    Write-Host "The taskbar tray icon starts amber while Docker builds/starts the KG, then turns green when healthy."
    Write-Host "Right-click the tray icon anytime to Open FalkorDB UI, Rebuild & Restart, Sync .kg/ Backups Now, toggle Start with Windows, or Stop KG & Quit."
    Write-Host "Restart any open terminals or IDE windows so they pick up 'kg' on PATH and the installed skill."
    Write-Host ""
    Write-Host "To uninstall shortcuts later:"
    Write-Host "  powershell -ExecutionPolicy Bypass -File `"$installerScript`" -Uninstall"
}

Install-RepoGraphsKg
