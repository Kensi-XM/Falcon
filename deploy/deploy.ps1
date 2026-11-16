# Builds Falcon for the board and installs it there over SSH.
#
#   .\deploy\deploy.ps1            update the app (build -> upload -> restart)
#   .\deploy\deploy.ps1 -Setup     first time: also create user, folders, admin password, Tor address
#   .\deploy\deploy.ps1 -Https     also set up HTTPS for the home network (setup-https.sh)
#   .\deploy\deploy.ps1 -Encrypt   also move the data into an encrypted container (asks for
#                                  a disk password - run it in your own terminal)
#   .\deploy\deploy.ps1 -Tunnel    also prepare for Cloudflare Tunnel: Tor on its own port 5081,
#                                  trust X-Forwarded-* on 5080 (setup-tunnel.sh)
#   .\deploy\unlock.ps1            after a reboot of an encrypted board: open the data
#
# Needs SSH key login to the board. It connects only TWICE (upload + install), so with a
# Windows Hello key you confirm two times per deploy.
param(
    [string]$Target = 'root@192.168.2.106',
    [string]$Runtime = 'linux-arm64',   # 64-bit board (uname -m = aarch64); 32-bit: linux-arm
    [switch]$Setup,
    [switch]$Https,
    [switch]$Encrypt,
    [switch]$Tunnel
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$out = Join-Path $root 'publish'
$stage = Join-Path ([IO.Path]::GetTempPath()) 'falcon-deploy'
$bundle = Join-Path ([IO.Path]::GetTempPath()) 'falcon-deploy.tar'

function Invoke-Native([scriptblock]$cmd, [string]$what) {
    & $cmd
    if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)" }
}

Write-Host "== Building for $Runtime" -ForegroundColor Cyan
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
Invoke-Native { dotnet publish (Join-Path $root 'Falcon\Falcon.csproj') -c Release -r $Runtime --self-contained -o $out -p:DebugType=none -v:q -nologo } 'Build'

Write-Host '== Packing' -ForegroundColor Cyan
foreach ($p in @($stage, $bundle)) { if (Test-Path $p) { Remove-Item $p -Recurse -Force } }
New-Item -ItemType Directory $stage | Out-Null
Invoke-Native { tar -czf (Join-Path $stage 'falcon.tar.gz') -C $out . } 'Packing'
# Scripts written on Windows may have CRLF line endings - bash needs LF.
$utf8 = New-Object Text.UTF8Encoding($false)
foreach ($f in 'falcon.service', 'setup-board.sh', 'install-on-board.sh', 'setup-https.sh', 'setup-encryption.sh', 'setup-tunnel.sh') {
    $text = [IO.File]::ReadAllText((Join-Path $PSScriptRoot $f)) -replace "`r`n", "`n"
    [IO.File]::WriteAllText((Join-Path $stage $f), $text, $utf8)
}
# One file = one upload = one confirmation.
Invoke-Native { tar -cf $bundle -C $stage . } 'Bundling'
'{0:N1} MB' -f ((Get-Item $bundle).Length / 1MB) | Write-Host

Write-Host "== Uploading to $Target (connection 1 of 2)" -ForegroundColor Cyan
Invoke-Native { scp -q $bundle "${Target}:/tmp/falcon-deploy.tar" } 'Upload'

# Everything on the board in ONE connection. No double quotes inside: Windows PowerShell 5.1
# mangles them for native programs.
$steps = @(
    'set -e',
    'rm -rf /tmp/falcon-deploy',
    'mkdir /tmp/falcon-deploy',
    'tar -xf /tmp/falcon-deploy.tar -C /tmp/falcon-deploy --no-same-owner',
    'rm -f /tmp/falcon-deploy.tar'
)
if ($Setup) { $steps += 'echo == First-time setup - answer the questions below', 'bash /tmp/falcon-deploy/setup-board.sh' }
if ($Https) { $steps += 'echo == HTTPS for the home network', 'bash /tmp/falcon-deploy/setup-https.sh' }
# install-on-board.sh deletes the upload folder - keep the encryption script.
if ($Encrypt) { $steps += 'cp /tmp/falcon-deploy/setup-encryption.sh /root/falcon-setup-encryption.sh' }
if ($Tunnel) { $steps += 'cp /tmp/falcon-deploy/setup-tunnel.sh /root/falcon-setup-tunnel.sh' }
$steps += 'bash /tmp/falcon-deploy/install-on-board.sh'
if ($Encrypt) { $steps += 'echo == Encrypting the data - answer the questions below', 'bash /root/falcon-setup-encryption.sh', 'rm -f /root/falcon-setup-encryption.sh' }
if ($Tunnel) { $steps += 'echo == Cloudflare Tunnel: Tor to its own port, trust the tunnel port', 'bash /root/falcon-setup-tunnel.sh', 'rm -f /root/falcon-setup-tunnel.sh' }

Write-Host '== Installing (connection 2 of 2)' -ForegroundColor Cyan
# -t (a terminal) only when the board asks questions.
$sshArgs = @($Target)
if ($Setup -or $Encrypt) { $sshArgs = @('-t') + $sshArgs }
Invoke-Native { ssh @sshArgs ($steps -join '; ') } 'Install'

Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item $bundle -Force -ErrorAction SilentlyContinue
Write-Host '== Done' -ForegroundColor Green
