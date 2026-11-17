# Falcon installer for Windows 10/11 and Windows Server (x64). Installs Falcon as a Windows
# service that starts with the computer. Run it from the unpacked release folder in a
# PowerShell window opened "as Administrator":
#
#   powershell -ExecutionPolicy Bypass -File .\install.ps1          asks a few questions
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Yes -Port 8080 -Modules chat,music,files
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
#
# Run it again with a newer release to update: the database, files and settings are kept.
#
#   app       C:\Program Files\Falcon
#   settings  C:\Program Files\Falcon\appsettings.Production.json   (kept on updates)
#   data      C:\ProgramData\Falcon       (database, keys, uploaded files - back this up)
#   service   "Falcon" (services.msc), runs as the virtual account NT SERVICE\Falcon
param(
    [int]$Port = 0,
    [ValidateSet('', '0.0.0.0', '127.0.0.1')][string]$Listen = '',
    # Sections to switch on: chat, music, files, wled (the rest go off). AIR needs Linux (BlueZ).
    [string[]]$Modules,
    [string]$WledHost = '',
    [string]$Admin = '',
    [string]$InstallDir = (Join-Path $env:ProgramFiles 'Falcon'),
    [string]$DataDir = (Join-Path $env:ProgramData 'Falcon'),
    [switch]$OpenFirewall,
    [switch]$Yes,
    [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$service = 'Falcon'
$optional = 'chat', 'music', 'files', 'wled'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run PowerShell "as Administrator" (right click -> Run as administrator).'
}

function Ask([string]$question, [string]$default) {
    if ($Yes) { return $default }
    $answer = Read-Host "$question [$default]"
    if ($answer) { $answer } else { $default }
}
function Confirm([string]$question, [bool]$default) {
    if ($Yes) { return $default }
    $hint = if ($default) { 'Y/n' } else { 'y/N' }
    $answer = Read-Host "$question [$hint]"
    if (-not $answer) { return $default }
    return $answer -match '^[Yy]'
}

# ---------- uninstall ----------
if ($Uninstall) {
    if (Get-Service $service -ErrorAction SilentlyContinue) {
        Stop-Service $service -ErrorAction SilentlyContinue
        sc.exe delete $service | Out-Null
    }
    Get-NetFirewallRule -DisplayName 'Falcon' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    if (Test-Path $InstallDir) {
        $keep = Join-Path $InstallDir 'appsettings.Production.json'
        if (Test-Path $keep) { Copy-Item $keep (Join-Path $DataDir 'appsettings.Production.json.bak') -Force }
        Remove-Item -Recurse -Force $InstallDir
    }
    Write-Host "== Falcon removed. Data kept in $DataDir (settings copy: appsettings.Production.json.bak)."
    exit 0
}

$source = Join-Path $PSScriptRoot 'app'
if (-not (Test-Path (Join-Path $source 'Falcon.exe'))) { throw "app\Falcon.exe not found next to install.ps1 - run it from the unpacked release folder" }

# ---------- settings (appsettings.Production.json next to Falcon.exe) ----------
$settingsFile = Join-Path $InstallDir 'appsettings.Production.json'
$first = -not (Test-Path $settingsFile)
$settings = if ($first) { New-Object PSObject } else { Get-Content $settingsFile -Raw | ConvertFrom-Json }

# Reads / writes "A.B.C" in the settings object (Windows PowerShell 5 has no -AsHashtable).
function Get-Setting([string]$path) {
    $node = $settings
    foreach ($key in $path.Split('.')) {
        if ($null -eq $node -or -not ($node.PSObject.Properties.Name -contains $key)) { return $null }
        $node = $node.$key
    }
    return $node
}
function Set-Setting([string]$path, $value) {
    $keys = $path.Split('.')
    $node = $settings
    for ($i = 0; $i -lt $keys.Length - 1; $i++) {
        if (-not ($node.PSObject.Properties.Name -contains $keys[$i])) {
            $node | Add-Member -NotePropertyName $keys[$i] -NotePropertyValue (New-Object PSObject)
        }
        $node = $node.($keys[$i])
    }
    $last = $keys[-1]
    if ($node.PSObject.Properties.Name -contains $last) { $node.$last = $value }
    else { $node | Add-Member -NotePropertyName $last -NotePropertyValue $value }
}
function Remove-Setting([string]$path) {
    $keys = $path.Split('.')
    $parent = Get-Setting ($keys[0..($keys.Length - 2)] -join '.')
    if ($parent) { $parent.PSObject.Properties.Remove($keys[-1]) }
}

# Address and port
$curPort = 5080; $curListen = '0.0.0.0'
if ((Get-Setting 'Kestrel.Endpoints.Http.Url') -match '^http://([^:/]+):(\d+)') { $curListen = $Matches[1]; $curPort = [int]$Matches[2] }
if (-not $Port) { $Port = [int](Ask 'Port for Falcon' $curPort) }
if (-not $Listen) {
    $Listen = if (Confirm 'Open Falcon to other devices on the network? (no = this computer only)' ($curListen -ne '127.0.0.1')) { '0.0.0.0' } else { '127.0.0.1' }
}
Set-Setting 'Kestrel.Endpoints.Http.Url' "http://${Listen}:$Port"
Set-Setting 'Falcon.DataDirectory' $DataDir

# Sections
$want = @{}
foreach ($m in $optional) {
    $current = Get-Setting "Falcon.Modules.$m"
    $want[$m] = if ($null -ne $current) { [bool]$current } else { $m -in 'chat', 'music', 'files' }
}
if ($Modules) {
    $list = $Modules -join ',' -split '[,\s]+' | Where-Object { $_ }
    foreach ($m in $list) { if ($m -notin $optional) { throw "Unknown section '$m' (one of: $($optional -join ', '))" } }
    foreach ($m in $optional) { $want[$m] = $m -in $list }
} elseif (-not $Yes) {
    Write-Host 'Sections (DASHBOARD and USERS are always on):'
    $want.chat = Confirm '  CHAT - messages, rooms, voice messages, attachments?' $want.chat
    $want.music = $want.chat -and (Confirm '  MUSIC - one playlist of all music sent to the chat?' $want.music)
    $want.files = Confirm '  FILES - personal and shared file folders?' $want.files
    $want.wled = Confirm '  LED_CONTROL - a WLED LED strip on your network?' $want.wled
}
if (-not $want.chat) { $want.music = $false }
foreach ($m in $optional) { Set-Setting "Falcon.Modules.$m" $want[$m] }
Set-Setting 'Falcon.Modules.air' $false # Bluetooth sensor: Linux only
if ($want.wled) {
    if (-not $WledHost) { $WledHost = Get-Setting 'Wled.Host' }
    $WledHost = Ask 'WLED controller address (IP or name)' ($(if ($WledHost) { $WledHost } else { '192.168.1.50' }))
    Set-Setting 'Wled.Host' $WledHost
}

# First administrator (new install only)
$generated = $null
if ($first -or (Get-Setting 'Falcon.InitialAdmin.Password')) {
    if (-not $Admin) { $Admin = Get-Setting 'Falcon.InitialAdmin.UserName' }
    if (-not $Admin) { $Admin = 'admin' }
    $Admin = Ask 'Administrator name' $Admin
    if ($Admin -notmatch '^[A-Za-z0-9._@+-]+$') { throw 'Administrator name: only latin letters, digits and . _ @ + -' }
    $password = $env:FALCON_ADMIN_PASSWORD
    if (-not $password) { $password = Get-Setting 'Falcon.InitialAdmin.Password' }
    while (-not $password -and -not $Yes) {
        $secure = Read-Host 'Administrator password (at least 12 characters, empty = generate one)' -AsSecureString
        $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
        if (-not $plain) { break }
        if ($plain.Length -lt 12) { Write-Host '   too short'; continue }
        $again = Read-Host 'Once more' -AsSecureString
        if ($plain -eq [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($again))) { $password = $plain }
        else { Write-Host '   the passwords differ' }
    }
    if (-not $password) {
        $chars = [char[]]'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
        $bytes = New-Object byte[] 20
        [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
        $password = -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
        $generated = $password
    }
    if ($password.Length -lt 12) { throw 'The administrator password must have at least 12 characters' }
    Set-Setting 'Falcon.InitialAdmin.UserName' $Admin
    Set-Setting 'Falcon.InitialAdmin.Password' $password
}

# ---------- service account, folders, rights ----------
$account = "NT SERVICE\$service"
New-Item -ItemType Directory -Force $DataDir | Out-Null

$existing = Get-Service $service -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host '== Stopping Falcon'
    Stop-Service $service
    (Get-Service $service).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
}

Write-Host "== Installing the app into $InstallDir"
New-Item -ItemType Directory -Force $InstallDir | Out-Null
# Mirror the new version; the settings file stays.
robocopy $source $InstallDir /MIR /XF appsettings.Production.json /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Copying the app failed (robocopy $LASTEXITCODE)" }
$settings | ConvertTo-Json -Depth 10 | Set-Content -Encoding UTF8 $settingsFile

if (-not $existing) {
    Write-Host "== Creating the service '$service'"
    New-Service -Name $service -BinaryPathName "`"$InstallDir\Falcon.exe`"" -DisplayName 'Falcon home dashboard' `
        -Description 'Falcon: chat, files and home devices in the browser' -StartupType Automatic | Out-Null
    # A virtual account: no password, rights only where given below (not LocalSystem).
    sc.exe config $service obj= $account | Out-Null
    # Restart after a crash: 5 s, 5 s, 30 s.
    sc.exe failure $service reset= 86400 actions= restart/5000/restart/5000/restart/30000 | Out-Null
}

# Data and settings (they hold the password hashes, keys and the admin password): service + admins only.
icacls $DataDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" "${account}:(OI)(CI)M" | Out-Null
icacls $settingsFile /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" "${account}:R" | Out-Null
icacls $InstallDir /grant "${account}:(OI)(CI)RX" | Out-Null

if ($Listen -ne '127.0.0.1') {
    $rule = Get-NetFirewallRule -DisplayName 'Falcon' -ErrorAction SilentlyContinue
    if ($rule) { $rule | Set-NetFirewallRule -Profile Private }
    if ($rule) { $rule | Get-NetFirewallPortFilter | Set-NetFirewallPortFilter -LocalPort $Port }
    elseif ($OpenFirewall -or (Confirm "Allow other devices in your HOME network (private network profile) to reach port $Port?" $true)) {
        New-NetFirewallRule -DisplayName 'Falcon' -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Private | Out-Null
    }
}

Write-Host '== Starting Falcon'
Start-Service $service
$ok = $false
for ($i = 0; $i -lt 120 -and -not $ok; $i++) {
    Start-Sleep -Seconds 1
    try { $ok = (Invoke-WebRequest "http://127.0.0.1:$Port/login.html" -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200 } catch { }
}
if (-not $ok) {
    Write-Host '!! Falcon did not answer. Recent errors (Event Viewer -> Windows Logs -> Application):'
    Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = '.NET Runtime', $service; StartTime = (Get-Date).AddMinutes(-5) } -MaxEvents 10 -ErrorAction SilentlyContinue |
        ForEach-Object { Write-Host $_.Message }
    exit 1
}

# Falcon answers only after creating the administrator: the password is not needed in the
# settings any more (it is in the database, hashed). Change it later in USERS.
if (Get-Setting 'Falcon.InitialAdmin.Password') {
    Remove-Setting 'Falcon.InitialAdmin.Password'
    $settings | ConvertTo-Json -Depth 10 | Set-Content -Encoding UTF8 $settingsFile
}

$ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -First 1).IPAddress
Write-Host ''
Write-Host '== Falcon is running'
if ($Listen -eq '127.0.0.1') { Write-Host "   http://127.0.0.1:$Port   (this computer only)" }
else { Write-Host "   http://${ip}:$Port   (on this computer: http://localhost:$Port)" }
Write-Host "   sections: $(($optional | Where-Object { $want[$_] }) -join ', ')"
if ($generated) {
    Write-Host "   administrator: $Admin   password: $generated"
    Write-Host '   (shown only now - write it down; change it in USERS -> password)'
} elseif ($first) {
    Write-Host "   administrator: $Admin"
}
Write-Host "   settings: $settingsFile  then  Restart-Service Falcon"
