<#
.SYNOPSIS
    Runs a remote action against one or more machines and reports the result.

.DESCRIPTION
    Backs the portal's asset actions: power control, running a command, and
    starting/stopping services or processes. Everything goes over PowerShell
    remoting (WinRM) as the account the portal runs under, and every action
    returns a per-machine result so nothing fails quietly.

.PARAMETER Action
    reboot | shutdown | logoff | command | services | processes |
    service-control | kill-process

.EXAMPLE
    .\Invoke-AssetAction.ps1 -ComputerName PC1,PC2 -Action reboot -OutFile r.json

.EXAMPLE
    .\Invoke-AssetAction.ps1 -ComputerName PC1 -Action command `
        -Command "Get-Service Spooler | Select-Object Status" -OutFile r.json
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)] [string[]] $ComputerName,
    [Parameter(Mandatory = $true)]
    [ValidateSet('reboot', 'shutdown', 'logoff', 'command', 'services', 'processes',
                 'service-control', 'kill-process')]
    [string] $Action,

    [string] $Command,
    [string] $Target,
    [string] $Operation,
    [string] $Username,
    [string] $Password,
    [string] $OutFile = (Join-Path $PSScriptRoot 'action.json'),
    [int]    $TimeoutSeconds = 180,
    [int]    $DelaySeconds = 10,
    [string] $Message
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$ProgressPreference = 'SilentlyContinue'

function Split-List($Value) {
    return @($Value) |
        ForEach-Object { "$_" -split ',' } |
        ForEach-Object { $_.Trim() } |
        Where-Object { $_ }
}

<#
    Is this target the machine the portal itself runs on?

    Remoting to yourself needs a WSMan listener that a workstation often does
    not have - the WinRM service can be running and still answer with "the
    requested HTTP URL was not available" because no listener is registered.
    It also buys nothing: the work would run as the very account already
    running this script. So recognise ourselves and run in-process instead.
#>
function Test-LocalTarget {
    param([string] $Name)

    if (-not $Name) { return $false }
    $candidate = $Name.Trim().TrimEnd('.')
    if (-not $candidate) { return $false }

    $known = [System.Collections.Generic.List[string]]::new()
    foreach ($n in @('localhost', '.', '(local)', '127.0.0.1', '::1', $env:COMPUTERNAME)) {
        if ($n) { $known.Add($n) }
    }
    try { $known.Add([System.Net.Dns]::GetHostEntry('').HostName) } catch { }
    try {
        # Someone may well have typed the machine's own IP address.
        foreach ($ip in [System.Net.Dns]::GetHostAddresses([System.Net.Dns]::GetHostName())) {
            $known.Add($ip.IPAddressToString)
        }
    } catch { }

    foreach ($n in $known) {
        if ($n -and $candidate -ieq $n.TrimEnd('.')) { return $true }
    }
    # BBOXIT-05 and BBOXIT-05.example.net are the same machine.
    if ($env:COMPUTERNAME -and $candidate -ilike "$env:COMPUTERNAME.*") { return $true }
    return $false
}

<#
    Run a block on the target, whether that means over the session or right
    here. Every action goes through this so local and remote cannot drift.
#>
function Invoke-OnTarget {
    param(
        [Parameter(Mandatory = $true)] [scriptblock] $ScriptBlock,
        [object[]] $ArgumentList,
        $Session
    )

    $splat = @{ ScriptBlock = $ScriptBlock }
    if ($ArgumentList) { $splat['ArgumentList'] = $ArgumentList }
    if ($Session)      { $splat['Session'] = $Session }
    return Invoke-Command @splat
}

$ComputerName = @(Split-List $ComputerName)
if (-not $ComputerName.Count) { throw 'No computer names were supplied.' }

$credential = $null
if ($Username -and $Password) {
    $secure = ConvertTo-SecureString $Password -AsPlainText -Force
    $credential = New-Object System.Management.Automation.PSCredential($Username, $secure)
}

$results = @()

foreach ($target in $ComputerName) {
    $started = Get-Date
    $isLocal = Test-LocalTarget $target
    $record = [ordered]@{
        host = $target; ok = $false; error = $null; output = $null; data = $null
        via = if ($isLocal) { 'local' } else { 'winrm' }
    }

    $session = $null
    try {
        if (-not $isLocal) {
            $sessionArgs = @{ ComputerName = $target; ErrorAction = 'Stop' }
            if ($credential) { $sessionArgs['Credential'] = $credential }
            $session = New-PSSession @sessionArgs
        }

        switch ($Action) {

            'reboot' {
                # shutdown.exe rather than Restart-Computer: it takes a delay
                # and a message, so whoever is sitting at the machine gets
                # warning instead of losing their work.
                Invoke-OnTarget -Session $session -ScriptBlock {
                    param($d, $m)
                    if ($m) { & shutdown.exe /r /t $d /c $m } else { & shutdown.exe /r /t $d }
                } -ArgumentList $DelaySeconds, $Message | Out-Null
                $record.ok = $true
                $record.output = "Restart scheduled in $DelaySeconds second(s)."
            }

            'shutdown' {
                Invoke-OnTarget -Session $session -ScriptBlock {
                    param($d, $m)
                    if ($m) { & shutdown.exe /s /t $d /c $m } else { & shutdown.exe /s /t $d }
                } -ArgumentList $DelaySeconds, $Message | Out-Null
                $record.ok = $true
                $record.output = "Shutdown scheduled in $DelaySeconds second(s)."
            }

            'logoff' {
                # Fails harmlessly when nobody is signed in at the console.
                try {
                    Invoke-OnTarget -Session $session -ScriptBlock { & shutdown.exe /l } | Out-Null
                } catch { }
                $record.ok = $true
                $record.output = 'Sign-out requested for the console session.'
            }

            'command' {
                if (-not $Command) { throw 'No command was supplied.' }
                $out = Invoke-OnTarget -Session $session -ScriptBlock {
                    param($c)
                    $result = @{ output = ''; error = $null }
                    try {
                        # Capture both streams so a failing command explains itself.
                        $text = Invoke-Expression $c 2>&1 | Out-String
                        $result.output = $text
                    } catch {
                        $result.error = $_.Exception.Message
                    }
                    return $result
                } -ArgumentList $Command

                $record.output = $out.output
                $record.error = $out.error
                $record.ok = ($null -eq $out.error)
            }

            'services' {
                $data = Invoke-OnTarget -Session $session -ScriptBlock {
                    Get-CimInstance Win32_Service |
                        Select-Object Name, DisplayName, State, StartMode, StartName |
                        Sort-Object DisplayName
                }
                $record.data = @($data | ForEach-Object {
                    [ordered]@{
                        name = $_.Name; display_name = $_.DisplayName; state = $_.State
                        start_mode = $_.StartMode; account = $_.StartName
                    }
                })
                $record.ok = $true
            }

            'processes' {
                $data = Invoke-OnTarget -Session $session -ScriptBlock {
                    Get-Process | Sort-Object -Property WorkingSet64 -Descending |
                        Select-Object -First 60 Id, ProcessName, WorkingSet64, CPU
                }
                $record.data = @($data | ForEach-Object {
                    [ordered]@{
                        pid = $_.Id; name = $_.ProcessName
                        memory_bytes = $_.WorkingSet64
                        cpu_seconds = if ($null -ne $_.CPU) { [math]::Round($_.CPU, 1) } else { $null }
                    }
                })
                $record.ok = $true
            }

            'service-control' {
                if (-not $Target) { throw 'No service name was supplied.' }
                if ($Operation -notin 'start', 'stop', 'restart') { throw "Unknown service operation '$Operation'." }
                $out = Invoke-OnTarget -Session $session -ScriptBlock {
                    param($name, $op)
                    $result = @{ state = $null; error = $null }
                    try {
                        switch ($op) {
                            'start'   { Start-Service   -Name $name -ErrorAction Stop }
                            'stop'    { Stop-Service    -Name $name -Force -ErrorAction Stop }
                            'restart' { Restart-Service -Name $name -Force -ErrorAction Stop }
                        }
                        Start-Sleep -Milliseconds 800
                        $result.state = (Get-Service -Name $name -ErrorAction Stop).Status.ToString()
                    } catch {
                        $result.error = $_.Exception.Message
                    }
                    return $result
                } -ArgumentList $Target, $Operation

                $record.error = $out.error
                $record.ok = ($null -eq $out.error)
                $record.output = if ($out.state) { "$Target is now $($out.state)." } else { $null }
            }

            'kill-process' {
                if (-not $Target) { throw 'No process id was supplied.' }
                $out = Invoke-OnTarget -Session $session -ScriptBlock {
                    param($processId)
                    $result = @{ error = $null; name = $null }
                    try {
                        $p = Get-Process -Id $processId -ErrorAction Stop
                        $result.name = $p.ProcessName
                        Stop-Process -Id $processId -Force -ErrorAction Stop
                    } catch {
                        $result.error = $_.Exception.Message
                    }
                    return $result
                } -ArgumentList ([int]$Target)

                $record.error = $out.error
                $record.ok = ($null -eq $out.error)
                $record.output = if ($out.name) { "Stopped $($out.name) (pid $Target)." } else { $null }
            }
        }
    } catch {
        $message = $_.Exception.Message
        if ($message -match 'HTTP URL was not available|WS-Management protocol') {
            # The service is up but has no listener - a different fix from
            # "remoting is switched off", so say which one it is.
            $message = "$message  (WinRM is running on $target but has no listener; run 'winrm quickconfig' or 'Enable-PSRemoting -Force' there)"
        } elseif ($message -match 'WinRM|Kerberos|cannot connect') {
            $message = "$message  (this needs PowerShell remoting; enable it with 'Enable-PSRemoting -Force' or by Group Policy)"
        }
        $record.error = $message
    } finally {
        if ($session) { Remove-PSSession $session -ErrorAction SilentlyContinue }
    }

    $record.duration_ms = [int]((Get-Date) - $started).TotalMilliseconds
    $results += $record
}

$directory = Split-Path -Parent $OutFile
if ($directory -and -not (Test-Path $directory)) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
}

$json = ConvertTo-Json -InputObject @($results) -Depth 8 -Compress
[System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))

$okCount = @($results | Where-Object { $_.ok }).Count
Write-Host "[action] $Action - $okCount of $($results.Count) machine(s) succeeded"
