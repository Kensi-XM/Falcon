# Adds this computer's SSH public key to the board, so deploys work without a password.
# Works only while the board still accepts password login (the Falcon board no longer does:
# add new keys from a device that already has access). Run once; you type the board password:
#   .\deploy\setup-ssh-key.ps1 root@192.168.2.106
param(
    [Parameter(Mandatory = $true)][string]$Target
)

$ErrorActionPreference = 'Stop'

# Prefer an ed25519 key, fall back to RSA; create ed25519 if there is none.
$keyDir = Join-Path $HOME '.ssh'
$pub = @('id_ed25519.pub', 'id_rsa.pub') | ForEach-Object { Join-Path $keyDir $_ } | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $pub) {
    Write-Host 'No SSH key found - creating ~/.ssh/id_ed25519 ...'
    ssh-keygen -t ed25519 -f (Join-Path $keyDir 'id_ed25519') -N '""' | Out-Null
    $pub = Join-Path $keyDir 'id_ed25519.pub'
}

Write-Host "Copying $pub to $Target (enter the board password when asked)..."
# Append the key, then drop duplicate lines (so running this twice is harmless).
# No double quotes in the remote command: Windows PowerShell 5.1 mangles them for native programs.
Get-Content $pub -Raw | ssh $Target 'umask 077; mkdir -p ~/.ssh; cat >> ~/.ssh/authorized_keys; sort -u -o ~/.ssh/authorized_keys ~/.ssh/authorized_keys'
if ($LASTEXITCODE -ne 0) { throw "ssh failed with exit code $LASTEXITCODE" }

Write-Host 'Checking key login...'
ssh -o BatchMode=yes $Target 'echo OK: key login works on $(hostname)'
