$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

docker compose up -d --pull always --no-build --force-recreate
docker compose ps
