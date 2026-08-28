<#
.SYNOPSIS
    Installs the IT Asset Portal scanning agent on this machine.

.DESCRIPTION
    The agent is the answer to everything the portal cannot reach by itself:
    laptops that are rarely on the office network, machines with WinRM
    switched off, and sites with no route back to the portal server. It scans
    locally on a schedule and posts the result to the portal over HTTP(S), so
    only an outbound connection is needed.

    What this installs:
      * C:\Program Files\ITAssetAgent\        the agent script and its config
      * a scheduled task running as SYSTEM    every N minutes, and at startup

    Nothing listens on a port, and no inbound firewall rule is created.

.PARAMETER Server
    Base URL of the portal, e.g. http://portal.corp.local:3000

.PARAMETER Token
    Enrolment token from Agents -> Enrolment tokens in the portal.

.PARAMETER IntervalMinutes
    How often to report. The portal can change this later; the agent picks up
    the new value on its next check-in.

.PARAMETER Uninstall
    Remove the agent and its scheduled task.

.EXAMPLE
    .\install-agent.ps1 -Server http://portal.corp.local:3000 -Token abc123

.EXAMPLE
    .\install-agent.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string] $Server,
    [string] $Token,
    [int]    $IntervalMinutes = 240,
    [switch] $Uninstall,
    [switch] $RunNow
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$InstallDir = Join-Path $env:ProgramFiles 'ITAssetAgent'
$TaskName   = 'IT Asset Portal Agent'
$AgentFile  = Join-Path $InstallDir 'agent.ps1'
$ConfigFile = Join-Path $InstallDir 'config.json'

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-Administrator)) {
    throw 'Run this from an elevated PowerShell window - installing a scheduled task as SYSTEM needs administrator rights.'
}

# ------------------------------------------------------------- uninstall ---

if ($Uninstall) {
    Write-Host 'Removing the IT Asset Portal agent...'
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host '  scheduled task removed'
    } else {
        Write-Host '  no scheduled task found'
    }
    if (Test-Path $InstallDir) {
        Remove-Item -Path $InstallDir -Recurse -Force
        Write-Host "  removed $InstallDir"
    }
    Write-Host 'Done. The portal will show this agent as stale; delete it there to tidy up.'
    return
}

# -------------------------------------------------------------- install ---

if (-not $Server) { throw 'A -Server URL is required.' }
if (-not $Token)  { throw 'A -Token is required. Create one in the portal under Agents.' }

$Server = $Server.TrimEnd('/')

Write-Host "Installing the IT Asset Portal agent"
Write-Host "  portal:   $Server"
Write-Host "  interval: every $IntervalMinutes minute(s)"

if (-not (Test-Path $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

# --- enrol first, so a bad token fails before anything is installed -------
Write-Host '  enrolling...'
$enrolBody = @{
    token    = $Token
    hostname = $env:COMPUTERNAME
    os       = (Get-CimInstance Win32_OperatingSystem).Caption
    version  = '1.0.0'
} | ConvertTo-Json -Compress

try {
    $enrol = Invoke-RestMethod -Uri "$Server/api/agent/enrol" -Method Post `
        -Body $enrolBody -ContentType 'application/json' -TimeoutSec 60
} catch {
    throw "Enrolment failed: $($_.Exception.Message). Check the server address and that the token is still valid."
}

if (-not $enrol.agent_key) { throw 'The portal did not return an agent key.' }
Write-Host '  enrolled successfully'

if ($enrol.interval_minutes) { $IntervalMinutes = [int]$enrol.interval_minutes }

@{
    server           = $Server
    agent_key        = $enrol.agent_key
    interval_minutes = $IntervalMinutes
    installed_at     = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
} | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8

# The config holds a bearer credential, so keep it to administrators and SYSTEM.
$acl = Get-Acl $ConfigFile
$acl.SetAccessRuleProtection($true, $false)
$acl.SetAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule('SYSTEM', 'FullControl', 'Allow')))
$acl.SetAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule('Administrators', 'FullControl', 'Allow')))
Set-Acl -Path $ConfigFile -AclObject $acl

# --- fetch the agent script itself ----------------------------------------
Write-Host '  downloading the agent...'
try {
    Invoke-WebRequest -Uri "$Server/agent/agent.ps1" -OutFile $AgentFile -UseBasicParsing -TimeoutSec 60
} catch {
    throw "Could not download the agent script: $($_.Exception.Message)"
}

# --- scheduled task -------------------------------------------------------
Write-Host '  registering the scheduled task...'

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$AgentFile`""

# At startup as well as on the interval, so a laptop that was off overnight
# reports as soon as it is back rather than waiting for the next slot.
$triggers = @(
    (New-ScheduledTaskTrigger -AtStartup),
    (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) `
        -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes))
)

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -DontStopOnIdleEnd `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
    -MultipleInstances IgnoreNew

$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers `
    -Settings $settings -Principal $principal -Force `
    -Description 'Scans this machine and reports its inventory to the IT Asset Portal.' | Out-Null

Write-Host '  scheduled task registered'

Start-ScheduledTask -TaskName $TaskName
Write-Host ''
Write-Host 'Installed. The first check-in runs now; the machine should appear in the portal within a minute or two.'
Write-Host "To remove it later:  & '$PSCommandPath' -Uninstall"
