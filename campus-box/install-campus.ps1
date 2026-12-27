<#
.SYNOPSIS
  OpenHW Campus Box — One-Click / Guided Installer for Windows PowerShell
#>
[CmdletBinding()]
param(
  [switch]$NonInteractive,
  [switch]$Demo,
  [string]$LanIp = "",
  [string]$PairingCode = ""
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BackendDir = Resolve-Path (Join-Path $ScriptDir "..")

Write-Host "==========================================" -ForegroundColor Cyan
Write-Host "  OpenHW Campus Box Guided Installer" -ForegroundColor Cyan
Write-Host "==========================================" -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "Node.js 18+ is required. Download from https://nodejs.org/"
  exit 1
}

$WizardArgs = @()
if ($NonInteractive) { $WizardArgs += "--non-interactive"; $WizardArgs += "--yes" }
if ($Demo) { $WizardArgs += "--demo" }
if ($LanIp) { $WizardArgs += "--lan-ip"; $WizardArgs += $LanIp }
if ($PairingCode) { $WizardArgs += "--pairing-code"; $WizardArgs += $PairingCode }

Push-Location $ScriptDir
try {
  & node (Join-Path $ScriptDir "setup-wizard.mjs") @WizardArgs
  if ($LASTEXITCODE -ne 0) {
    throw "setup-wizard.mjs exited with code $LASTEXITCODE"
  }

  $HasDocker = $false
  if (Get-Command docker -ErrorAction SilentlyContinue) {
    & docker compose version *> $null
    if ($LASTEXITCODE -eq 0) { $HasDocker = $true }
  }

  if ($HasDocker) {
    Write-Host "Starting OpenHW Campus Box via Docker Compose..." -ForegroundColor Green
    & docker compose -f (Join-Path $ScriptDir "docker-compose.yml") up -d
  } else {
    Write-Host "Docker Compose not found; starting native Node backend..." -ForegroundColor Yellow
    if (-not (Test-Path (Join-Path $BackendDir "node_modules"))) {
      Push-Location $BackendDir
      & npm ci --omit=dev
      Pop-Location
    }
    Copy-Item (Join-Path $ScriptDir ".env") (Join-Path $BackendDir ".env") -Force
    Start-Process -FilePath "npm" -ArgumentList "start" -WorkingDirectory $BackendDir -WindowStyle Minimized
  }

  $ProjectorHtml = Join-Path $ScriptDir "projector-join.html"
  Write-Host "`nProjector join card ready: $ProjectorHtml" -ForegroundColor Green
  if (-not $NonInteractive -and (Test-Path $ProjectorHtml)) {
    Start-Process $ProjectorHtml
  }
} finally {
  Pop-Location
}
