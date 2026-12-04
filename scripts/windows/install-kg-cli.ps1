<#
.SYNOPSIS
    Installs the self-updating `kg` CLI (`kg.mjs`, `kg.cmd`, POSIX `kg` shim) into
    %LOCALAPPDATA%\repo_graphs\bin, adds it to User PATH, and installs the global
    `knowledge-graph-cli` skill.

.PARAMETER WaitSeconds
    Optional maximum seconds to wait/poll for $ServerUrl/cli/kg.mjs while Docker
    builds or starts the KG container (default: 0).

.PARAMETER SkipSkill
    Skip installing (or uninstalling) the global skill at
    %USERPROFILE%\.gemini\antigravity\skills\knowledge-graph-cli\SKILL.md.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\windows\install-kg-cli.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\windows\install-kg-cli.ps1 -WaitSeconds 180
#>
[CmdletBinding()]
param(
    [string]$BinDir = (Join-Path $env:LOCALAPPDATA "repo_graphs\bin"),
    [string]$ServerUrl = $(if (-not [string]::IsNullOrWhiteSpace($env:KG_URL)) { $env:KG_URL.Trim() } else { "http://127.0.0.1:8787" }),
    [string]$RepoSlug = $(if (-not [string]::IsNullOrWhiteSpace($env:KG_REPO)) { $env:KG_REPO.Trim() } else { "terrybuck/locally_hosted_kg" }),
    [string]$Branch = $(if (-not [string]::IsNullOrWhiteSpace($env:KG_BRANCH)) { $env:KG_BRANCH.Trim() } else { "main" }),
    [string]$SkillDir = $(if (-not [string]::IsNullOrWhiteSpace($env:KG_SKILL_DIR)) { $env:KG_SKILL_DIR.Trim() } else { Join-Path $env:USERPROFILE ".gemini\antigravity\skills\knowledge-graph-cli" }),
    [int]$WaitSeconds = 0,
    [switch]$SkipSkill,
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Enable TLS 1.2 on Windows PowerShell 5.1 (GitHub rejects TLS 1.0/1.1) and avoid slow PS 5.1 progress bars.
if ($PSVersionTable.PSVersion.Major -lt 6 -and ([int][Net.ServicePointManager]::SecurityProtocol -ne 0)) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}
$ProgressPreference = "SilentlyContinue"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path
$LocalBundle = Join-Path $RepoRoot "packages\kg-cli\dist\kg.mjs"
$LocalSkill = Join-Path $RepoRoot "skills\knowledge-graph-cli\SKILL.md"
$TargetMjs = Join-Path $BinDir "kg.mjs"
$TargetCmd = Join-Path $BinDir "kg.cmd"
$TargetSh = Join-Path $BinDir "kg"
$TargetSkill = Join-Path $SkillDir "SKILL.md"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

if ($Uninstall.IsPresent) {
    foreach ($f in @($TargetMjs, $TargetCmd, $TargetSh)) {
        if (Test-Path $f) {
            Remove-Item -Path $f -Force
            Write-Host "Removed: $f"
        }
    }
    if (-not $SkipSkill.IsPresent -and (Test-Path $TargetSkill)) {
        Remove-Item -Path $TargetSkill -Force
        Write-Host "Removed: $TargetSkill"
        $remaining = @(Get-ChildItem -Path $SkillDir -Force -ErrorAction SilentlyContinue)
        if ($remaining.Count -eq 0) {
            Remove-Item -Path $SkillDir -Force -ErrorAction SilentlyContinue
        }
    }
    Write-Host "kg CLI uninstalled."
    exit 0
}

function Install-GlobalAntigravitySkill {
    if ($SkipSkill.IsPresent) {
        return
    }
    $skillContent = $null
    $skillSource = $null

    if (Test-Path $LocalSkill) {
        $candidate = [System.IO.File]::ReadAllText($LocalSkill, $Utf8NoBom)
        if (-not [string]::IsNullOrWhiteSpace($candidate) -and ($candidate.TrimStart() -match '^---')) {
            $skillContent = $candidate
            $skillSource = $LocalSkill
        }
    }
    if ([string]::IsNullOrWhiteSpace($skillContent)) {
        $rawSkillUrl = "https://raw.githubusercontent.com/$RepoSlug/$Branch/skills/knowledge-graph-cli/SKILL.md"
        $tmpSkill = Join-Path ([System.IO.Path]::GetTempPath()) ("kg_skill_" + [Guid]::NewGuid().ToString("N") + ".md")
        try {
            try {
                Invoke-WebRequest -Uri $rawSkillUrl -OutFile $tmpSkill -TimeoutSec 10 -UseBasicParsing
                if ((Test-Path $tmpSkill) -and ((Get-Item $tmpSkill).Length -gt 0)) {
                    $candidate = [System.IO.File]::ReadAllText($tmpSkill, $Utf8NoBom)
                    if (-not [string]::IsNullOrWhiteSpace($candidate) -and ($candidate.TrimStart() -match '^---')) {
                        $skillContent = $candidate
                        $skillSource = $rawSkillUrl
                    }
                }
            } catch {
                if (Test-Path $tmpSkill) { Remove-Item -Path $tmpSkill -Force -ErrorAction SilentlyContinue }
            }
            if ([string]::IsNullOrWhiteSpace($skillContent) -and (Get-Command gh -ErrorAction SilentlyContinue)) {
                $dlProc = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" `
                    -ArgumentList "/d /s /c `"gh api repos/$RepoSlug/contents/skills/knowledge-graph-cli/SKILL.md?ref=$Branch -H Accept:application/vnd.github.raw > `"$tmpSkill`"`"" `
                    -NoNewWindow -Wait -PassThru
                if ($dlProc.ExitCode -eq 0 -and (Test-Path $tmpSkill) -and ((Get-Item $tmpSkill).Length -gt 0)) {
                    $candidate = [System.IO.File]::ReadAllText($tmpSkill, $Utf8NoBom)
                    if (-not [string]::IsNullOrWhiteSpace($candidate) -and ($candidate.TrimStart() -match '^---')) {
                        $skillContent = $candidate
                        $skillSource = "github:$RepoSlug"
                    }
                }
            }
        } finally {
            if (Test-Path $tmpSkill) { Remove-Item -Path $tmpSkill -Force -ErrorAction SilentlyContinue }
        }
    }

    if ([string]::IsNullOrWhiteSpace($skillContent)) {
        Write-Warning "Could not locate valid knowledge-graph-cli/SKILL.md; skipping global skill install."
        return
    }

    if (-not (Test-Path $SkillDir)) {
        New-Item -ItemType Directory -Path $SkillDir -Force | Out-Null
    }
    [System.IO.File]::WriteAllText($TargetSkill, $skillContent, $Utf8NoBom)
    Write-Host "Installed skill  : $TargetSkill (from $skillSource)" -ForegroundColor Green
}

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

function Test-LoopbackUrl {
    param([string]$Url)
    try {
        $uri = [System.Uri]$Url
        return ($uri.Host -eq "127.0.0.1" -or $uri.Host -eq "localhost" -or $uri.Host -eq "::1" -or $uri.Host -eq "[::1]")
    } catch {
        return $false
    }
}

$EffectiveKgToken = if (-not [string]::IsNullOrWhiteSpace($env:KG_TOKEN)) {
    $env:KG_TOKEN.Trim()
} elseif (Test-LoopbackUrl -Url $ServerUrl) {
    Read-DotEnvValue -EnvPath (Join-Path $RepoRoot ".env") -Key "KG_API_TOKEN"
} else {
    $null
}

function Try-DownloadCliBundle {
    param(
        [string]$Url,
        [string]$DestPath,
        [int]$TimeoutSec = 3,
        [switch]$SendAuthHeaders
    )
    try {
        $reqParams = @{
            Uri = $Url
            OutFile = $DestPath
            TimeoutSec = $TimeoutSec
            UseBasicParsing = $true
        }
        if ($SendAuthHeaders.IsPresent) {
            $reqParams["MaximumRedirection"] = 0
            $headers = @{}
            if (-not [string]::IsNullOrWhiteSpace($EffectiveKgToken)) {
                $headers["Authorization"] = "Bearer $EffectiveKgToken"
            }
            if (-not [string]::IsNullOrWhiteSpace($env:KG_CF_ACCESS_CLIENT_ID) -and -not [string]::IsNullOrWhiteSpace($env:KG_CF_ACCESS_CLIENT_SECRET)) {
                $headers["CF-Access-Client-Id"] = $env:KG_CF_ACCESS_CLIENT_ID.Trim()
                $headers["CF-Access-Client-Secret"] = $env:KG_CF_ACCESS_CLIENT_SECRET.Trim()
            }
            if ($headers.Count -gt 0) {
                $reqParams["Headers"] = $headers
            }
        }
        Invoke-WebRequest @reqParams
        if ((Test-Path $DestPath) -and ((Get-Item $DestPath).Length -gt 0)) {
            $firstLine = Get-Content -Path $DestPath -TotalCount 1
            if ($firstLine -match '^#!/usr/bin/env node') {
                return "ok"
            }
        }
    } catch {
        $statusCode = $null
        try {
            if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
                $statusCode = [int]$_.Exception.Response.StatusCode
            }
        } catch {
            # Ignore non-HTTP exceptions
        }
        if (Test-Path $DestPath) {
            Remove-Item -Path $DestPath -Force -ErrorAction SilentlyContinue
        }
        if ($SendAuthHeaders.IsPresent -and ($statusCode -in @(301, 302, 303, 307, 308, 401, 403))) {
            Write-Warning "$Url returned HTTP $statusCode (authentication required or blocked; set KG_TOKEN / KG_CF_ACCESS_* to download from server)."
            return "auth_failed"
        }
        return "retry"
    }
    if (Test-Path $DestPath) {
        Remove-Item -Path $DestPath -Force -ErrorAction SilentlyContinue
    }
    return "retry"
}

# Install the global skill first so it is always present even if Docker is still starting.
Install-GlobalAntigravitySkill

if (-not (Test-Path $BinDir)) {
    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
}

$tmpFile = Join-Path $BinDir ("kg.tmp." + [Guid]::NewGuid().ToString("N") + ".mjs")
$sourceLabel = $null
$bundleUrl = ($ServerUrl.TrimEnd('/')) + "/cli/kg.mjs"

try {
    # 1. Try running local KG server first so CLI matches the active container
    $dlStatus = Try-DownloadCliBundle -Url $bundleUrl -DestPath $tmpFile -SendAuthHeaders
    if ($dlStatus -eq "ok") {
        $sourceLabel = $bundleUrl
    } elseif ($dlStatus -ne "auth_failed" -and $WaitSeconds -gt 0) {
        Write-Host "Waiting up to ${WaitSeconds}s for KG server at $bundleUrl (Docker may still be building/starting)..." -ForegroundColor Cyan
        $deadline = (Get-Date).AddSeconds($WaitSeconds)
        while ((Get-Date) -lt $deadline) {
            Start-Sleep -Seconds 2
            $dlStatus = Try-DownloadCliBundle -Url $bundleUrl -DestPath $tmpFile -SendAuthHeaders
            if ($dlStatus -eq "ok") {
                $sourceLabel = $bundleUrl
                break
            }
            if ($dlStatus -eq "auth_failed") {
                break
            }
        }
    }

    if ($dlStatus -eq "auth_failed") {
        throw "Refusing to fall back to GitHub Releases after $bundleUrl rejected authentication. Set KG_TOKEN to match KG_API_TOKEN in .env (and KG_CF_ACCESS_CLIENT_ID/SECRET if Cloudflare Access is enabled), then re-run."
    }

    # 2. Fallback to local repo build output
    if (-not $sourceLabel -and (Test-Path $LocalBundle)) {
        Copy-Item -Path $LocalBundle -Destination $tmpFile -Force
        $sourceLabel = $LocalBundle
    }

    # 3. Fallback to public GitHub Release asset (no gh required)
    if (-not $sourceLabel) {
        $releaseUrl = "https://github.com/$RepoSlug/releases/latest/download/kg.mjs"
        if ((Try-DownloadCliBundle -Url $releaseUrl -DestPath $tmpFile -TimeoutSec 15) -eq "ok") {
            $sourceLabel = $releaseUrl
        }
    }

    # 4. Fallback to GitHub Release asset via gh CLI (supports private forks)
    if (-not $sourceLabel -and (Get-Command gh -ErrorAction SilentlyContinue)) {
        $ghTmp = Join-Path ([System.IO.Path]::GetTempPath()) ("kg_gh_" + [Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $ghTmp -Force | Out-Null
        $prevGhEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & gh release download --repo $RepoSlug --pattern kg.mjs --dir $ghTmp --clobber 2>$null
            $ghExit = $LASTEXITCODE
            $ghFile = Join-Path $ghTmp "kg.mjs"
            if ($ghExit -eq 0 -and (Test-Path $ghFile) -and ((Get-Item $ghFile).Length -gt 0)) {
                Copy-Item -Path $ghFile -Destination $tmpFile -Force
                $sourceLabel = "github:$RepoSlug"
            }
        } finally {
            $ErrorActionPreference = $prevGhEap
            Remove-Item -Path $ghTmp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    if (-not $sourceLabel) {
        throw "Could not obtain kg.mjs from $bundleUrl, local build ($LocalBundle), or GitHub release. Start the KG server or run 'npm run build' first."
    }

    $firstLine = Get-Content -Path $tmpFile -TotalCount 1
    if ($firstLine -notmatch '^#!/usr/bin/env node') {
        throw "Downloaded kg.mjs failed validation (missing Node shebang)."
    }

    Move-Item -Path $tmpFile -Destination $TargetMjs -Force
} finally {
    if (Test-Path $tmpFile) {
        Remove-Item -Path $tmpFile -Force -ErrorAction SilentlyContinue
    }
}

$cmdShim = "@echo off`r`nnode `"%~dp0kg.mjs`" %*`r`n"
[System.IO.File]::WriteAllText($TargetCmd, $cmdShim, [System.Text.Encoding]::ASCII)

$shShim = '#!/usr/bin/env sh' + "`n" + 'exec node "$(dirname "$0")/kg.mjs" "$@"' + "`n"
[System.IO.File]::WriteAllText($TargetSh, $shShim, $Utf8NoBom)

# Ensure BinDir is on user PATH (idempotent)
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
$entries = @()
if ($userPath) {
    $entries = $userPath -split ';' | Where-Object { $_ -ne '' }
}
$alreadyOnPath = @($entries | Where-Object { $_.TrimEnd('\').ToLowerInvariant() -eq $BinDir.TrimEnd('\').ToLowerInvariant() })
if ($alreadyOnPath.Count -eq 0) {
    $newUserPath = if ($userPath) { "$userPath;$BinDir" } else { $BinDir }
    [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
    Write-Host "Added $BinDir to User PATH (restart terminals / IDE to pick up 'kg')." -ForegroundColor Yellow
}

if ($env:Path -notlike "*$BinDir*") {
    $env:Path = "$env:Path;$BinDir"
}

Write-Host "Installed kg CLI : $TargetCmd (from $sourceLabel)" -ForegroundColor Green
if (Get-Command node -ErrorAction SilentlyContinue) {
    & node $TargetMjs --version
} else {
    Write-Warning "Node.js (>=22) was not found on PATH. Install Node.js (winget install OpenJS.NodeJS.LTS) to run 'kg'."
}
