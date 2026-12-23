<#
.SYNOPSIS
    Option 1B Deploy Script: Local Docker Build -> Compressed SCP -> VPS docker load & Restart.
.DESCRIPTION
    Builds hacktive-be-core:latest locally (zero build RAM on the 2.8 GiB VPS),
    saves and gzips the image to avoid Windows PowerShell 5.1 binary-pipe corruption,
    uploads via scp, loads into Docker on the VPS, runs TypeORM migrations, recreates
    ONLY core-be (leaving oracle-db and nginx untouched), and verifies health.
.EXAMPLE
    .\deploy\deploy.ps1
.EXAMPLE
    .\deploy\deploy.ps1 -SkipTests
.EXAMPLE
    .\deploy\deploy.ps1 -SkipTests -RunSeed
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [string]$VpsHost = $(if ($env:VPS_HOST) { $env:VPS_HOST } else { "10.8.0.5" }),

    [string]$VpsUser = "corethree",

    [int]$VpsPort = 2222,

    [string]$SshKey = "$HOME\.ssh\subsync_deploy_ed25519",

    [string]$AppDir = "/opt/subsync",

    [string]$ImageRepo = "hacktive-be-core",

    [string]$Platform = "linux/arm64",

    [string]$HealthUrl = "https://hacktive-api.iketutkrisna.my.id/health",

    [switch]$SkipTests,

    [switch]$RunSeed,

    [switch]$SkipHealthCheck
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($VpsHost)) {
    throw "VpsHost is required. Pass -VpsHost <IP_OR_DOMAIN> or set `$env:VPS_HOST."
}

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

$tempTar = Join-Path $env:TEMP ("{0}-{1}.tar" -f $ImageRepo, ([guid]::NewGuid().ToString("N").Substring(0, 8)))
$tempTarGz = "$tempTar.gz"

function Assert-LastExitCode {
    param([string]$StepName)
    if ($LASTEXITCODE -ne 0) {
        throw "Step '$StepName' failed with exit code $LASTEXITCODE."
    }
}

try {
    # 1. Local Quality Gate (offloaded from the 2.8 GiB VPS)
    if (-not $SkipTests) {
        Write-Host "`n[1/5] Running local typecheck, tests, and build..." -ForegroundColor Cyan
        npm run typecheck
        Assert-LastExitCode "npm run typecheck"

        npm test
        Assert-LastExitCode "npm test"

        npm run build
        Assert-LastExitCode "npm run build"
    } else {
        Write-Host "`n[1/5] Skipping local tests (-SkipTests set)." -ForegroundColor Yellow
    }

    # 2. Local Multi-Stage Docker Build (linux/arm64 for aarch64 VPS)
    $shortSha = "manual"
    try {
        $gitSha = (& git rev-parse --short HEAD 2>$null)
        if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($gitSha)) {
            $shortSha = $gitSha.Trim()
        }
    } catch {
        $shortSha = "manual"
    }

    $latestTag = "${ImageRepo}:latest"
    $shaTag = "${ImageRepo}:sha-${shortSha}"

    Write-Host "`n[2/5] Building Docker image locally ($latestTag, $shaTag) for $Platform..." -ForegroundColor Cyan
    docker build --platform $Platform -t $latestTag -t $shaTag .
    Assert-LastExitCode "docker build"

    # 3. Save & GZip locally (safe on Windows PowerShell 5.1; cuts ~150 MB -> ~45-55 MB)
    Write-Host "`n[3/5] Saving and compressing image archive..." -ForegroundColor Cyan
    docker save -o $tempTar $latestTag $shaTag
    Assert-LastExitCode "docker save"

    $srcStream = [System.IO.File]::OpenRead($tempTar)
    $dstStream = [System.IO.File]::Create($tempTarGz)
    $gzipStream = New-Object System.IO.Compression.GZipStream(
        $dstStream,
        [System.IO.Compression.CompressionLevel]::Optimal
    )
    try {
        $srcStream.CopyTo($gzipStream)
    } finally {
        $gzipStream.Dispose()
        $dstStream.Dispose()
        $srcStream.Dispose()
    }

    $sizeMb = [Math]::Round(((Get-Item $tempTarGz).Length / 1MB), 1)
    Write-Host "Compressed archive ready: $sizeMb MB" -ForegroundColor Green

    # 4. Upload archive via SCP & deploy over SSH
    $remoteTarget = "${VpsUser}@${VpsHost}"
    $remoteArchive = "/tmp/${ImageRepo}-${shortSha}.tar.gz"

    $scpArgs = @("-P", "$VpsPort")
    $sshArgs = @("-p", "$VpsPort")
    if (-not [string]::IsNullOrWhiteSpace($SshKey) -and (Test-Path $SshKey)) {
        $scpArgs += @("-i", $SshKey)
        $sshArgs += @("-i", $SshKey)
    }

    Write-Host "`n[4/5] Uploading archive to ${remoteTarget}:${remoteArchive}..." -ForegroundColor Cyan
    & scp @scpArgs $tempTarGz "${remoteTarget}:${remoteArchive}"
    Assert-LastExitCode "scp upload"

    $runSeedFlag = if ($RunSeed) { "1" } else { "0" }
    $remoteScript = @"
set -euo pipefail
cd "$AppDir"

if [ -f "docker-compose.yml" ]; then
  COMPOSE_FILE="docker-compose.yml"
elif [ -f "docker-compose.prod.yml" ]; then
  COMPOSE_FILE="docker-compose.prod.yml"
else
  echo "ERROR: Neither docker-compose.yml nor docker-compose.prod.yml found in $AppDir"
  exit 1
fi

# Save previous running image ID for fast rollback
docker inspect --format='{{.Image}}' subsync-core-be > "$AppDir/.last_good_image" 2>/dev/null || true

# Load newly uploaded image and remove temp archive immediately
gunzip -c "$remoteArchive" | docker load
rm -f "$remoteArchive"

# Apply pending Oracle migrations using compiled JS (no ts-node!)
# Redirect stdin from /dev/null so docker compose never consumes the piped bash script.
docker compose -f "`$COMPOSE_FILE" --env-file .env.production run --rm -T core-be \
  node ./node_modules/typeorm/cli.js migration:run -d dist/db/data-source.js < /dev/null

if [ "$runSeedFlag" = "1" ]; then
  echo "Running idempotent demo seed..."
  docker compose -f "`$COMPOSE_FILE" --env-file .env.production run --rm -T core-be \
    node dist/db/seeds/seed.js < /dev/null
fi

# Recreate ONLY core-be (leaves oracle-db untouched)
docker compose -f "`$COMPOSE_FILE" --env-file .env.production up -d --no-deps --force-recreate core-be < /dev/null

# Wait up to 60s for container healthcheck to pass
for i in `$(seq 1 12); do
  STATUS=`$(docker inspect --format='{{.State.Health.Status}}' subsync-core-be 2>/dev/null || echo "starting")
  echo "Health check attempt `$i: `$STATUS"
  if [ "`$STATUS" = "healthy" ]; then
    break
  fi
  sleep 5
done

if [ "`$(docker inspect --format='{{.State.Health.Status}}' subsync-core-be)" != "healthy" ]; then
  echo "ERROR: subsync-core-be failed health check! Recent logs:"
  docker compose -f "`$COMPOSE_FILE" --env-file .env.production logs --tail=50 core-be < /dev/null
  exit 1
fi

# Refresh subsync-nginx upstream IP for the recreated core-be container
docker compose -f "`$COMPOSE_FILE" --env-file .env.production restart nginx < /dev/null

# Free dangling layers to protect small VPS disk
docker image prune -f < /dev/null
echo "Remote deploy complete (tag: $shaTag)."
"@

    # Convert CRLF -> LF so Linux bash executes cleanly
    $remoteScriptLf = $remoteScript -replace "`r`n", "`n"

    Write-Host "`n[5/5] Loading image, migrating DB, and restarting core-be on VPS..." -ForegroundColor Cyan
    $remoteScriptLf | & ssh @sshArgs $remoteTarget "bash -s"
    Assert-LastExitCode "ssh remote deploy"

    if (-not $SkipHealthCheck) {
        Write-Host "`nRunning external HTTPS smoke check: $HealthUrl" -ForegroundColor Cyan
        $healthResp = Invoke-RestMethod -Uri $HealthUrl -Method Get -TimeoutSec 15
        if ($healthResp.data.database -ne "connected") {
            throw "Health check returned unexpected database status: $($healthResp | ConvertTo-Json -Compress)"
        }
        Write-Host "External HTTPS health check passed (database: connected)!" -ForegroundColor Green
    }

    Write-Host "`nDeployment succeeded ($shaTag)!" -ForegroundColor Green
} finally {
    if (Test-Path $tempTar) { Remove-Item $tempTar -Force -ErrorAction SilentlyContinue }
    if (Test-Path $tempTarGz) { Remove-Item $tempTarGz -Force -ErrorAction SilentlyContinue }
    Pop-Location
}
