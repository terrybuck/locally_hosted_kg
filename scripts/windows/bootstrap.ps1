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
      $env:KG_INSTALL_DIR = "C:\path\to\install"   (default: %LOCALAPPDATA%\repo_graphs\repo)
      $env:KG_SKILL_DIR   = "C:\path\to\skill"     (default: %USERPROFILE%\.gemini\antigravity\skills\knowledge-graph-cli)
      $env:KG_NO_STARTUP  = "1"                    (skip Windows Startup shortcut)
      $env:KG_NO_LAUNCH   = "1"                    (install only, do not launch tray now)
#>

function Install-RepoGraphsKg {
    Set-StrictMode -Version Latest
    $ErrorActionPreference = "Stop"

    $repo = if (-not [string]::IsNullOrWhiteSpace($env:KG_REPO)) { $env:KG_REPO } else { "terrybuck/locally_hosted_kg" }
    $branch = if (-not [string]::IsNullOrWhiteSpace($env:KG_BRANCH)) { $env:KG_BRANCH } else { "main" }
    $installDir = if (-not [string]::IsNullOrWhiteSpace($env:KG_INSTALL_DIR)) {
        $env:KG_INSTALL_DIR
    } else {
        Join-Path $env:LOCALAPPDATA "repo_graphs\repo"
    }
    $noStartup = ($env:KG_NO_STARTUP -eq "1" -or $env:KG_NO_STARTUP -eq "true")
    $noLaunch = ($env:KG_NO_LAUNCH -eq "1" -or $env:KG_NO_LAUNCH -eq "true")

    Write-Host ""
    Write-Host "=== locally_hosted_kg Knowledge Graph - Windows 1-Shot Installer ===" -ForegroundColor Cyan

    # 1. Check optional GitHub CLI authentication (not required for public repos, used for private forks if present)
    $hasGhAuth = $false
    if (Get-Command gh -ErrorAction SilentlyContinue) {
        $authProc = Start-Process -FilePath "gh" -ArgumentList @("auth", "status") -NoNewWindow -Wait -PassThru
        if ($authProc.ExitCode -eq 0) {
            $hasGhAuth = $true
        }
    }

    # 2. Check Docker availability (warn, do not block installing files/shortcuts)
    $hasDocker = $null -ne (Get-Command docker -ErrorAction SilentlyContinue)
    if (-not $hasDocker) {
        Write-Warning "Docker CLI was not found on PATH. Install Docker Desktop (winget install Docker.DockerDesktop) before starting the KG."
    }

    $hasGit = $null -ne (Get-Command git -ErrorAction SilentlyContinue)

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
        $graphsBackup = Join-Path $tempRoot "graphs_backup"
        $hadExistingGraphs = $false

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

            $existingGraphsDir = Join-Path $TargetDir "graphs"
            if (Test-Path $existingGraphsDir) {
                Write-Host "Preserving existing local graphs directory..." -ForegroundColor Yellow
                Copy-Item -Path $existingGraphsDir -Destination $graphsBackup -Recurse -Force
                $hadExistingGraphs = $true
            }

            $parentDir = Split-Path -Parent $TargetDir
            if (-not (Test-Path $parentDir)) {
                New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
            }

            if (Test-Path $TargetDir) {
                Remove-Item -Path $TargetDir -Recurse -Force
            }
            Copy-Item -Path $sourceDir -Destination $TargetDir -Recurse -Force

            if ($hadExistingGraphs) {
                $newGraphsDir = Join-Path $TargetDir "graphs"
                if (Test-Path $newGraphsDir) {
                    Remove-Item -Path $newGraphsDir -Recurse -Force
                }
                Copy-Item -Path $graphsBackup -Destination $newGraphsDir -Recurse -Force
            }
        } finally {
            if (Test-Path $tempRoot) {
                Remove-Item -Path $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    # 3. Clone, pull, or extract the repository into the managed install directory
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
            if ($statusExit -eq 0 -and $nonGraphDirty.Count -eq 0) {
                Write-Host "Updating repository via git pull --ff-only..." -ForegroundColor Cyan
                & git -C $installDir pull --ff-only
                if ($LASTEXITCODE -ne 0) {
                    Write-Warning "git pull did not complete cleanly (exit $LASTEXITCODE, possibly overlapping local graph changes). Continuing with existing local files."
                }
            } else {
                Write-Warning "Local changes detected in $installDir outside graphs/ and .kg/. Skipping git pull to preserve your edits."
            }
        } elseif (-not (Test-Path $installDir) -and $hasGit) {
            $parentDir = Split-Path -Parent $installDir
            if (-not (Test-Path $parentDir)) {
                New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
            }
            $cloned = $false
            if ($hasGhAuth) {
                Write-Host "Cloning $repo into $installDir via gh..." -ForegroundColor Cyan
                & gh repo clone $repo $installDir
                if ($LASTEXITCODE -eq 0) { $cloned = $true }
            } else {
                $cloneUrl = "https://github.com/$repo.git"
                Write-Host "Cloning $cloneUrl into $installDir..." -ForegroundColor Cyan
                & git clone --branch $branch $cloneUrl $installDir
                if ($LASTEXITCODE -eq 0) { $cloned = $true }
            }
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

    # 4. If upgrading while an older tray instance is running, stop it so the newly
    # updated tray script takes over instead of exiting on the single-instance mutex.
    $dockerBuilt = $false
    if (-not $noLaunch) {
        try {
            $existingTrayProcs = @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" -ErrorAction SilentlyContinue |
                Where-Object { $_.CommandLine -and $_.CommandLine -like "*kg-tray.ps1*" -and $_.ProcessId -ne $PID })
            foreach ($tp in $existingTrayProcs) {
                Write-Host "Stopping existing KG tray instance (PID $($tp.ProcessId)) to launch updated tray..." -ForegroundColor Cyan
                Stop-Process -Id $tp.ProcessId -Force -ErrorAction SilentlyContinue
            }
            if ($existingTrayProcs.Count -gt 0) {
                Start-Sleep -Milliseconds 600
            }
        } catch {
            # Best-effort only; tray mutex still prevents duplicate icons.
        }

        if ($hasDocker) {
            $composeFile = Join-Path $installDir "docker-compose.yml"
            $prevDockerEap = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                $null = & docker info --format "{{.ServerVersion}}" 2>$null
                if ($LASTEXITCODE -eq 0 -and (Test-Path $composeFile)) {
                    Write-Host "Building and starting KG Docker stack (docker compose up -d --build)..." -ForegroundColor Cyan
                    & docker compose -f $composeFile up -d --build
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
        $cliProc = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" `
            -ArgumentList $cliArgs `
            -NoNewWindow -Wait -PassThru
        if ($cliProc.ExitCode -ne 0) {
            Write-Warning "kg CLI was not installed yet (KG container may still be starting). Once healthy, run: powershell -ExecutionPolicy Bypass -File `"$cliInstallerScript`" -WaitSeconds 60"
        }
    }

    $skillDir = if (-not [string]::IsNullOrWhiteSpace($env:KG_SKILL_DIR)) {
        $env:KG_SKILL_DIR
    } else {
        Join-Path $env:USERPROFILE ".gemini\antigravity\skills\knowledge-graph-cli"
    }
    $skillPath = Join-Path $skillDir "SKILL.md"
    $binDir = Join-Path $env:LOCALAPPDATA "repo_graphs\bin"

    Write-Host ""
    Write-Host "Install location : $installDir" -ForegroundColor Green
    Write-Host "CLI bin dir      : $binDir" -ForegroundColor Green
    Write-Host "Antigravity skill: $skillPath" -ForegroundColor Green
    Write-Host "MCP endpoint     : http://127.0.0.1:8787/mcp" -ForegroundColor Green
    Write-Host "Health endpoint  : http://127.0.0.1:8787/health" -ForegroundColor Green
    Write-Host "CLI bundle       : http://127.0.0.1:8787/cli/kg.mjs" -ForegroundColor Green
    Write-Host "FalkorDB UI      : http://127.0.0.1:3000" -ForegroundColor Green
    Write-Host ""
    Write-Host "The taskbar tray icon starts amber while Docker builds/starts the KG, then turns green when healthy."
    Write-Host "Right-click the tray icon anytime to Open FalkorDB UI, Rebuild & Restart, Sync .kg/ Backups Now, toggle Start with Windows, or Stop KG & Quit."
    Write-Host "Restart any open terminals or Antigravity windows so they pick up 'kg' on PATH and the global Antigravity skill."
    Write-Host ""
    Write-Host "To uninstall shortcuts later:"
    Write-Host "  powershell -ExecutionPolicy Bypass -File `"$installerScript`" -Uninstall"
}

Install-RepoGraphsKg
