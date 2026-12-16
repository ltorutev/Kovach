# One-off setup, safe to run again:
#   1. a Docker network so Phoenix reaches kovach-db by name,
#   2. the phoenix role and database inside kovach-db (see init-db.sql).
#
# Needs in engine/.env: POSTGRES_USER (the kovach admin) and PHOENIX_DB_PASSWORD.

. (Join-Path $PSScriptRoot 'common.ps1')

$adminUser = Get-DotEnvValue 'POSTGRES_USER'
$phoenixPassword = Get-DotEnvValue 'PHOENIX_DB_PASSWORD'

# Existence checks list instead of inspect: in Windows PowerShell 5.1, a native command writing to
# stderr becomes a terminating error under $ErrorActionPreference = 'Stop', even when redirected.
$existing = docker network ls --filter "name=^$Network$" --format '{{.Name}}'
Assert-LastExitCode 'Listing Docker networks'
if (-not $existing) {
  docker network create $Network | Out-Null
  Assert-LastExitCode "Creating network $Network"
  Write-Host "Created network $Network."
}

$attached = docker inspect -f '{{json .NetworkSettings.Networks}}' $DbContainer
Assert-LastExitCode "Inspecting $DbContainer"
if ($attached -notmatch "`"$Network`"") {
  docker network connect $Network $DbContainer
  Assert-LastExitCode "Connecting $DbContainer to $Network"
  Write-Host "Connected $DbContainer to $Network."
}

# The SQL goes in through stdin and the password as a psql variable, so it is never written to a file or to
# the SQL history. It is visible for a moment in the container's process list: acceptable on a local machine.
Get-Content (Join-Path $PSScriptRoot 'init-db.sql') -Raw |
  docker exec -i $DbContainer psql -U $adminUser -d postgres -q -v "phoenix_password=$phoenixPassword"
Assert-LastExitCode 'Creating the phoenix role and database'
Write-Host 'Phoenix database ready.'
