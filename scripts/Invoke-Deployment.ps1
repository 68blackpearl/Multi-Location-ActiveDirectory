<#
.SYNOPSIS
    Installs or removes software on remote Windows machines.

.DESCRIPTION
    Called by the portal's deployment module. For an install it copies the
    package to the target and runs it silently; for an uninstall it runs the
    product's own uninstall command. Either way it reports the exit code and
    output from every machine so nothing fails quietly.

    Transport is WinRM (PowerShell remoting). Unlike inventory, which can fall
    back to DCOM, running a program needs a real remote session - so a machine
    without WinRM is reported as unreachable rather than silently skipped.

.PARAMETER ComputerName
    Comma-separated hosts. (powershell.exe -File binds "a,b" as one string,
    so the script splits it itself.)

.PARAMETER Action
    install   - copy SourceFile to the target and run it
    uninstall - run Command on the target (an MsiExec or vendor uninstaller)

.PARAMETER SourceFile
    Local path of the .msi/.exe to deploy. Required for -Action install.

.PARAMETER Arguments
    Silent-install switches, e.g. "/qn /norestart" or "/S".

.PARAMETER Command
    The full command line to run, used by -Action uninstall.

.PARAMETER TimeoutSeconds
    How long to allow the installer to run on each machine.

.EXAMPLE
    .\Invoke-Deployment.ps1 -ComputerName PC1,PC2 -Action install `
        -SourceFile C:\packages\7z.msi -Arguments "/qn /norestart" -OutFile out.json

.EXAMPLE
    .\Invoke-Deployment.ps1 -ComputerName PC1 -Action uninstall `
        -Command "MsiExec.exe /X{GUID} /qn /norestart" -OutFile out.json
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)] [string[]] $ComputerName,
    [Parameter(Mandatory = $true)] [ValidateSet('install', 'uninstall')] [string] $Action,

    [string] $SourceFile,
    [string] $Arguments = '',
    [string] $Command,

    [string] $Username,
    [string] $Password,
    [string] $OutFile = (Join-Path $PSScriptRoot 'deployment.json'),
    [int]    $TimeoutSeconds = 900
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
    Is this target the machine the portal itself runs on? Remoting to yourself
    needs a WSMan listener that a workstation often does not have, and it gains
    nothing - the work would run as the account already running this script.
    See Invoke-AssetAction.ps1, which recognises the same thing.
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
        foreach ($ip in [System.Net.Dns]::GetHostAddresses([System.Net.Dns]::GetHostName())) {
            $known.Add($ip.IPAddressToString)
        }
    } catch { }

    foreach ($n in $known) {
        if ($n -and $candidate -ieq $n.TrimEnd('.')) { return $true }
    }
    if ($env:COMPUTERNAME -and $candidate -ilike "$env:COMPUTERNAME.*") { return $true }
    return $false
}

<# Run a block on the target, whether that means over the session or here. #>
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

if ($Action -eq 'install') {
    if (-not $SourceFile) { throw 'An install needs -SourceFile.' }
    if (-not (Test-Path $SourceFile)) { throw "Package not found: $SourceFile" }
}
if ($Action -eq 'uninstall' -and -not $Command) {
    throw 'An uninstall needs -Command.'
}

$credential = $null
if ($Username -and $Password) {
    $secure = ConvertTo-SecureString $Password -AsPlainText -Force
    $credential = New-Object System.Management.Automation.PSCredential($Username, $secure)
}

# ------------------------------------------------------------- worker ------

<#
    Runs on the target machine. Start-Process -Wait gives us a real exit code,
    which is the whole point - "the installer was launched" is not the same as
    "the installer succeeded".
#>
$runner = {
    param($FilePath, $ArgumentList, $TimeoutSeconds)

    $result = @{ exit_code = $null; output = ''; error = $null }
    try {
        $startArgs = @{ FilePath = $FilePath; PassThru = $true; NoNewWindow = $true }
        if ($ArgumentList) { $startArgs['ArgumentList'] = $ArgumentList }

        $process = Start-Process @startArgs

        <#
            Touch .Handle before waiting.

            Start-Process -PassThru hands back a Process object that has not
            cached its native handle; once the process exits, .ExitCode reads
            back as $null. Reading .Handle first makes PowerShell keep the
            handle open, so the exit code survives - which is the entire point
            of running the installer.
        #>
        $null = $process.Handle

        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
            try { $process.Kill() } catch { }
            $result.error = "The installer did not finish within $TimeoutSeconds seconds and was stopped."
            return $result
        }
        $process.WaitForExit()
        $result.exit_code = $process.ExitCode
    } catch {
        $result.error = $_.Exception.Message
    }
    return $result
}

# MSI exit codes worth translating - 3010 in particular is a success.
function Describe-ExitCode($Code) {
    switch ($Code) {
        0     { return 'Success' }
        1602  { return 'Cancelled by the user' }
        1603  { return 'Fatal error during installation' }
        1605  { return 'That product is not installed' }
        1618  { return 'Another installation is already in progress' }
        1619  { return 'The installer package could not be opened' }
        1620  { return 'The installer package could not be read' }
        1633  { return 'Unsupported platform (32/64-bit mismatch)' }
        1638  { return 'Another version of this product is already installed' }
        3010  { return 'Success - a reboot is required' }
        default { if ($Code -eq 0) { return 'Success' } else { return "Installer returned exit code $Code" } }
    }
}

# -------------------------------------------------------------- main -------

$results = @()

foreach ($target in $ComputerName) {
    $started = Get-Date
    $record = [ordered]@{
        host      = $target
        ok        = $false
        exit_code = $null
        output    = $null
        error     = $null
        command   = $null
    }

    $isLocal = Test-LocalTarget $target
    $record.via = if ($isLocal) { 'local' } else { 'winrm' }

    $session = $null
    try {
        if (-not $isLocal) {
            $sessionArgs = @{ ComputerName = $target; ErrorAction = 'Stop' }
            if ($credential) { $sessionArgs['Credential'] = $credential }
            $session = New-PSSession @sessionArgs
        }

        if ($Action -eq 'install') {
            $leaf = Split-Path $SourceFile -Leaf
            # A per-deployment folder keeps concurrent jobs from colliding.
            $remoteDir = 'C:\Windows\Temp\portal-deploy'
            $remotePath = Join-Path $remoteDir $leaf

            Invoke-OnTarget -Session $session -ScriptBlock {
                param($d)
                if (-not (Test-Path $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
            } -ArgumentList $remoteDir | Out-Null

            if ($isLocal) {
                # Same machine - a plain copy, and skip it when the package is
                # already sitting where it would be copied to.
                if ((Resolve-Path $SourceFile).Path -ne $remotePath) {
                    Copy-Item -Path $SourceFile -Destination $remotePath -Force -ErrorAction Stop
                }
            } else {
                Copy-Item -Path $SourceFile -Destination $remotePath -ToSession $session -Force -ErrorAction Stop
            }

            if ($leaf -match '\.msi$') {
                $file = 'msiexec.exe'
                $argList = "/i `"$remotePath`" $Arguments"
            } else {
                $file = $remotePath
                $argList = $Arguments
            }
            $record.command = "$file $argList"

            $outcome = Invoke-OnTarget -Session $session -ScriptBlock $runner `
                -ArgumentList $file, $argList, $TimeoutSeconds

            # Tidy up whether it worked or not; a stale installer left in Temp
            # is somebody else's confusing problem later.
            Invoke-OnTarget -Session $session -ScriptBlock {
                param($p)
                try { Remove-Item -Path $p -Force -ErrorAction SilentlyContinue } catch { }
            } -ArgumentList $remotePath | Out-Null

        } else {
            # Uninstall: split the stored command into program + arguments.
            $cmd = $Command.Trim()
            if ($cmd -match '^"([^"]+)"\s*(.*)$') {
                $file = $Matches[1]; $argList = $Matches[2]
            } elseif ($cmd -match '^(\S+)\s*(.*)$') {
                $file = $Matches[1]; $argList = $Matches[2]
            } else {
                $file = $cmd; $argList = ''
            }
            if ($Arguments) { $argList = "$argList $Arguments".Trim() }
            $record.command = "$file $argList"

            $outcome = Invoke-OnTarget -Session $session -ScriptBlock $runner `
                -ArgumentList $file, $argList, $TimeoutSeconds
        }

        $record.exit_code = $outcome.exit_code
        $record.error = $outcome.error
        if ($null -ne $outcome.exit_code) {
            $record.output = Describe-ExitCode $outcome.exit_code
            $record.ok = ($outcome.exit_code -eq 0 -or $outcome.exit_code -eq 3010)
        }
    } catch {
        $message = $_.Exception.Message
        if ($message -match 'HTTP URL was not available|WS-Management protocol') {
            $message = "$message  (WinRM is running on $target but has no listener; run 'winrm quickconfig' or 'Enable-PSRemoting -Force' there)"
        } elseif ($message -match 'WinRM|Kerberos|cannot connect') {
            $message = "$message  (deployment needs PowerShell remoting; enable it with 'Enable-PSRemoting -Force' or by Group Policy)"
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

$json = ConvertTo-Json -InputObject @($results) -Depth 6 -Compress
[System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))

$okCount = @($results | Where-Object { $_.ok }).Count
Write-Host "[deploy] $okCount of $($results.Count) machine(s) succeeded -> $OutFile"
