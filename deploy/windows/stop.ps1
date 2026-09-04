$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

# Stops containers but keeps settings, conversations, clones, and Codex login.
docker compose stop
