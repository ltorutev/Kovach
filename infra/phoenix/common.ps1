# Shared by the Phoenix scripts. Reads engine/.env without printing any value.

$ErrorActionPreference = 'Stop'

$EngineDir = Resolve-Path (Join-Path $PSScriptRoot '..\..\engine')
$EnvFile = Join-Path $EngineDir '.env'

$Network = 'kovach-net'
$DbContainer = 'kovach-db'
$PhoenixContainer = 'kovach-phoenix'
# Pinned on purpose: a new major version migrates the database on start.
# Check https://github.com/Arize-ai/phoenix/blob/main/MIGRATION.md before changing it.
$PhoenixImage = 'arizephoenix/phoenix:version-23.0.0'

function Get-DotEnvValue([string]$Name) {
  if (-not (Test-Path $EnvFile)) { throw "Missing $EnvFile." }
  foreach ($line in Get-Content $EnvFile) {
    if ($line -match "^\s*$Name\s*=\s*(.*)\s*$") {
      $value = $Matches[1].Trim().Trim('"').Trim("'")
      if ($value -ne '') { return $value }
    }
  }
  throw "$Name is missing or empty in $EnvFile."
}

function Assert-LastExitCode([string]$What) {
  if ($LASTEXITCODE -ne 0) { throw "$What failed (exit code $LASTEXITCODE)." }
}
