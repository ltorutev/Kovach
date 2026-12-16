# Starts Phoenix as a trace viewer for Kovach (ADR-0003). Run setup-db.ps1 first.
#
#   UI:          http://localhost:6006
#   OTLP gRPC:   localhost:4317   (what Kovach exports to)
#
# Storage: the phoenix database in kovach-db. Traces older than 15 days are deleted.
# Phoenix is only a viewer: the source of truth is runs/<projectId>/<runId>/trace.jsonl.

. (Join-Path $PSScriptRoot 'common.ps1')

$env:PHOENIX_POSTGRES_PASSWORD = Get-DotEnvValue 'PHOENIX_DB_PASSWORD'

# List instead of inspect: see the note in setup-db.ps1 about stderr in Windows PowerShell 5.1.
$existing = docker ps -a --filter "name=^$PhoenixContainer$" --format '{{.Names}}'
Assert-LastExitCode 'Listing Docker containers'
if ($existing) {
  Write-Host "$PhoenixContainer already exists. To recreate it: docker rm -f $PhoenixContainer"
  exit 0
}

# `-e NAME` without a value copies it from this shell, so the password stays off the command line.
# Ports bound to 127.0.0.1 only: auth is off, so nothing outside this machine may reach it.
docker run -d --name $PhoenixContainer --restart unless-stopped `
  --network $Network `
  -p 127.0.0.1:6006:6006 `
  -p 127.0.0.1:4317:4317 `
  -e PHOENIX_POSTGRES_HOST=$DbContainer `
  -e PHOENIX_POSTGRES_PORT=5432 `
  -e PHOENIX_POSTGRES_USER=phoenix `
  -e PHOENIX_POSTGRES_PASSWORD `
  -e PHOENIX_POSTGRES_DB=phoenix `
  -e PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=15 `
  -e PHOENIX_ENABLE_AUTH=false `
  $PhoenixImage | Out-Null
Assert-LastExitCode "Starting $PhoenixContainer"
Write-Host "Phoenix starting: http://localhost:6006 (follow with: docker logs -f $PhoenixContainer)"
