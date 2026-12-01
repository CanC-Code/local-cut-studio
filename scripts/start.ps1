$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $RepoRoot

$python = if (Get-Command python -ErrorAction SilentlyContinue) { "python" } else { "python3" }
& $python "server/main.py"
