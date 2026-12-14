$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'env.ps1') -RequireNode
& $NpmCommand install three cannon-es @types/three
Write-Output "NPM_EXIT=$LASTEXITCODE"
