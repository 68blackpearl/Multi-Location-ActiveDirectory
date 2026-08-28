<#
    IT Asset Portal scanning agent.

    Runs as a scheduled task under SYSTEM. Collects this machine's inventory
    locally - no remoting, no inbound port, no credentials to store - and
    posts it to the portal.

    Everything here is deliberately local: the same facts the agentless
    scanner gathers over WMI, gathered against this machine instead. That is
    what makes the agent useful for laptops off the network and for machines
    where WinRM is switched off.

    Logs to  <install dir>\agent.log  (trimmed when it grows past 1 MB).
#>

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$InstallDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ConfigFile = Join-Path $InstallDir 'config.json'
$LogFile    = Join-Path $InstallDir 'agent.log'

function Write-Log([string] $Message) {
    $line = "{0}  {1}" -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Message
    try {
        if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 1MB) {
            $keep = Get-Content $LogFile -Tail 200
            Set-Content -Path $LogFile -Value $keep -Encoding UTF8
        }
        Add-Content -Path $LogFile -Value $line -Encoding UTF8
    } catch { }
    Write-Host $line
}

if (-not (Test-Path $ConfigFile)) {
    Write-Log 'No config.json found - the agent is not enrolled. Run install-agent.ps1.'
    exit 1
}

$config = Get-Content $ConfigFile -Raw | ConvertFrom-Json
if (-not $config.server -or -not $config.agent_key) {
    Write-Log 'config.json is missing the server address or agent key.'
    exit 1
}

# ----------------------------------------------------------- collectors ---

function Get-Prop($Object, [string] $Name) {
    if ($null -eq $Object) { return $null }
    if ($Object.PSObject.Properties.Name -notcontains $Name) { return $null }
    $value = $Object.$Name
    if ($value -is [string]) {
        $trimmed = $value.Trim()
        if ([string]::IsNullOrWhiteSpace($trimmed)) { return $null }
        return $trimmed
    }
    return $value
}

function ConvertTo-Iso($Value) {
    if ($null -eq $Value) { return $null }
    try { return ([datetime]$Value).ToString('yyyy-MM-dd HH:mm:ss') } catch { return $null }
}

$chassisMap = @{
    3 = 'desktop'; 4 = 'desktop'; 5 = 'desktop'; 6 = 'desktop'; 7 = 'desktop'; 15 = 'desktop'; 16 = 'desktop'
    8 = 'laptop';  9 = 'laptop'; 10 = 'laptop'; 11 = 'laptop'; 12 = 'laptop'; 14 = 'laptop'; 18 = 'laptop'; 21 = 'laptop'; 31 = 'laptop'
    13 = 'all_in_one'; 17 = 'server'; 23 = 'server'; 28 = 'server'; 29 = 'server'
    30 = 'tablet'; 32 = 'tablet'; 24 = 'workstation'; 25 = 'workstation'; 26 = 'workstation'
}

function Get-Inventory {
    $cs    = Get-CimInstance Win32_ComputerSystem
    $os    = Get-CimInstance Win32_OperatingSystem
    $bios  = Get-CimInstance Win32_BIOS -ErrorAction SilentlyContinue
    $encl  = Get-CimInstance Win32_SystemEnclosure -ErrorAction SilentlyContinue | Select-Object -First 1
    $cpus  = @(Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue)
    $mem   = @(Get-CimInstance Win32_PhysicalMemory -ErrorAction SilentlyContinue)
    $arrays = @(Get-CimInstance Win32_PhysicalMemoryArray -ErrorAction SilentlyContinue)
    $disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction SilentlyContinue)
    $nics  = @(Get-CimInstance Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=true' -ErrorAction SilentlyContinue)
    $video = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue)

    $boot = Get-Prop $os 'LastBootUpTime'
    $uptime = $null
    if ($boot) { try { $uptime = [int]((Get-Date) - [datetime]$boot).TotalSeconds } catch { } }

    $slots = 0
    foreach ($a in $arrays) { $n = Get-Prop $a 'MemoryDevices'; if ($n) { $slots += [int]$n } }

    $diskTotal = 0; $diskFree = 0
    foreach ($d in $disks) {
        $s = Get-Prop $d 'Size'; $f = Get-Prop $d 'FreeSpace'
        if ($s) { $diskTotal += [int64]$s }
        if ($f) { $diskFree += [int64]$f }
    }

    $cores = 0; $logical = 0
    foreach ($c in $cpus) {
        $x = Get-Prop $c 'NumberOfCores'; if ($x) { $cores += [int]$x }
        $y = Get-Prop $c 'NumberOfLogicalProcessors'; if ($y) { $logical += [int]$y }
    }

    $chassis = $null
    $types = Get-Prop $encl 'ChassisTypes'
    if ($types) { foreach ($t in @($types)) { if ($chassisMap.ContainsKey([int]$t)) { $chassis = $chassisMap[[int]$t]; break } } }

    # Who is using this machine: the console user, else the most recently used
    # profile, so a laptop scanned overnight still reports its owner.
    $loggedOn = Get-Prop $cs 'UserName'
    $loggedOnAt = $null
    if (-not $loggedOn) {
        try {
            $profiles = @(Get-CimInstance Win32_UserProfile -ErrorAction Stop |
                Where-Object { $_.SID -like 'S-1-5-21-*' -and $_.LastUseTime } |
                Sort-Object LastUseTime -Descending)
            if ($profiles.Count) {
                $p = $profiles[0]
                try {
                    $loggedOn = (New-Object System.Security.Principal.SecurityIdentifier($p.SID)).Translate(
                        [System.Security.Principal.NTAccount]).Value
                } catch {
                    $loggedOn = Split-Path $p.LocalPath -Leaf
                }
                $loggedOnAt = ConvertTo-Iso $p.LastUseTime
            }
        } catch { }
    }

    $model = Get-Prop $cs 'Model'
    $maker = Get-Prop $cs 'Manufacturer'
    $isVirtual = ($model -match 'Virtual|VMware|KVM|QEMU|Xen') -or ($maker -match 'VMware|innotek|QEMU|Xen')

    $inventory = [ordered]@{
        host       = $env:COMPUTERNAME
        asset_type = if ((Get-Prop $os 'Caption') -match 'Server') { 'server' } else { 'windows' }
        system = [ordered]@{
            name           = $env:COMPUTERNAME
            domain         = Get-Prop $cs 'Domain'
            workgroup      = Get-Prop $cs 'Workgroup'
            manufacturer   = $maker
            model          = $model
            system_sku     = Get-Prop $cs 'SystemSKUNumber'
            serial_number  = Get-Prop $bios 'SerialNumber'
            asset_tag      = Get-Prop $encl 'SMBIOSAssetTag'
            chassis        = $chassis
            memory_bytes   = Get-Prop $cs 'TotalPhysicalMemory'
            logged_on_user = $loggedOn
            logged_on_at   = $loggedOnAt
            uptime_seconds = $uptime
            is_virtual     = $isVirtual
        }
        os = [ordered]@{
            caption      = Get-Prop $os 'Caption'
            version      = Get-Prop $os 'Version'
            build        = Get-Prop $os 'BuildNumber'
            architecture = Get-Prop $os 'OSArchitecture'
            install_date = ConvertTo-Iso (Get-Prop $os 'InstallDate')
            service_pack = Get-Prop $os 'ServicePackMajorVersion'
        }
        bios = [ordered]@{
            vendor       = Get-Prop $bios 'Manufacturer'
            version      = Get-Prop $bios 'SMBIOSBIOSVersion'
            release_date = ConvertTo-Iso (Get-Prop $bios 'ReleaseDate')
        }
        cpu_summary = [ordered]@{
            name      = Get-Prop ($cpus | Select-Object -First 1) 'Name'
            count     = $cpus.Count
            cores     = $cores
            logical   = $logical
            speed_mhz = Get-Prop ($cpus | Select-Object -First 1) 'MaxClockSpeed'
        }
        memory_slots_total = $slots
        memory_slots_used  = $mem.Count
        disk_total_bytes   = $diskTotal
        disk_free_bytes    = $diskFree
        processors = @()
        memory     = @()
        disks      = @()
        network    = @()
        video      = @()
        software   = @()
        updates    = @()
    }

    foreach ($c in $cpus) {
        $inventory.processors += [ordered]@{
            name = Get-Prop $c 'Name'; manufacturer = Get-Prop $c 'Manufacturer'
            cores = Get-Prop $c 'NumberOfCores'; logical = Get-Prop $c 'NumberOfLogicalProcessors'
            speed_mhz = Get-Prop $c 'MaxClockSpeed'; socket = Get-Prop $c 'SocketDesignation'
        }
    }
    foreach ($m in $mem) {
        $inventory.memory += [ordered]@{
            slot = Get-Prop $m 'DeviceLocator'; capacity_bytes = Get-Prop $m 'Capacity'
            speed_mhz = Get-Prop $m 'Speed'; manufacturer = Get-Prop $m 'Manufacturer'
            part_number = Get-Prop $m 'PartNumber'; serial_number = Get-Prop $m 'SerialNumber'
        }
    }
    foreach ($d in $disks) {
        $inventory.disks += [ordered]@{
            drive = Get-Prop $d 'DeviceID'; label = Get-Prop $d 'VolumeName'
            file_system = Get-Prop $d 'FileSystem'
            size_bytes = Get-Prop $d 'Size'; free_bytes = Get-Prop $d 'FreeSpace'
        }
    }
    foreach ($n in $nics) {
        $ips = Get-Prop $n 'IPAddress'
        $inventory.network += [ordered]@{
            name = Get-Prop $n 'Description'; mac_address = Get-Prop $n 'MACAddress'
            ip_addresses = if ($ips) { (@($ips) -join ', ') } else { $null }
            gateway = if (Get-Prop $n 'DefaultIPGateway') { (@(Get-Prop $n 'DefaultIPGateway') -join ', ') } else { $null }
            dns_servers = if (Get-Prop $n 'DNSServerSearchOrder') { (@(Get-Prop $n 'DNSServerSearchOrder') -join ', ') } else { $null }
            dhcp_enabled = Get-Prop $n 'DHCPEnabled'
        }
    }
    foreach ($v in $video) {
        $h = Get-Prop $v 'CurrentHorizontalResolution'; $w = Get-Prop $v 'CurrentVerticalResolution'
        $inventory.video += [ordered]@{
            name = Get-Prop $v 'Name'; ram_bytes = Get-Prop $v 'AdapterRAM'
            driver_version = Get-Prop $v 'DriverVersion'
            resolution = if ($h -and $w) { "$h x $w" } else { $null }
        }
    }

    # Installed software, straight from the registry - fast locally, and it
    # carries the uninstall commands the portal needs to remove things later.
    $roots = @(
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($app in (Get-ItemProperty $roots -ErrorAction SilentlyContinue |
                      Where-Object { $_.DisplayName -and -not $_.SystemComponent })) {
        $iso = $null
        if ($app.InstallDate -match '^\d{8}$') {
            $iso = "$($app.InstallDate.Substring(0,4))-$($app.InstallDate.Substring(4,2))-$($app.InstallDate.Substring(6,2))"
        }
        $key = Split-Path $app.PSPath -Leaf
        $productCode = $null
        if ($key -match '^\{[0-9A-Fa-f-]{36}\}$') { $productCode = $key }

        $inventory.software += [ordered]@{
            name = $app.DisplayName; version = $app.DisplayVersion; publisher = $app.Publisher
            install_date = $iso; install_location = $app.InstallLocation
            size_bytes = if ($app.EstimatedSize) { [int64]$app.EstimatedSize * 1024 } else { $null }
            architecture = if ($app.PSPath -like '*WOW6432Node*') { 'x86' } else { 'x64' }
            package_type = 'msi/exe'
            registry_key = $key; product_code = $productCode
            uninstall_string = $app.UninstallString
            quiet_uninstall_string = $app.QuietUninstallString
        }
    }

    foreach ($u in @(Get-CimInstance Win32_QuickFixEngineering -ErrorAction SilentlyContinue)) {
        $inventory.updates += [ordered]@{
            hotfix_id = Get-Prop $u 'HotFixID'; description = Get-Prop $u 'Description'
            installed_on = ConvertTo-Iso (Get-Prop $u 'InstalledOn')
        }
    }

    return $inventory
}

# ---------------------------------------------------------------- main ----

try {
    Write-Log 'Collecting inventory...'
    $inventory = Get-Inventory
    Write-Log ("Collected: {0} software title(s), {1} update(s)." -f $inventory.software.Count, $inventory.updates.Count)

    $body = @{
        version   = '1.0.0'
        os        = $inventory.os.caption
        inventory = $inventory
    } | ConvertTo-Json -Depth 8 -Compress

    Write-Log ("Reporting to {0} ({1} KB)..." -f $config.server, [math]::Round($body.Length / 1KB))

    $response = Invoke-RestMethod -Uri "$($config.server)/api/agent/checkin" -Method Post `
        -Body $body -ContentType 'application/json' `
        -Headers @{ 'X-Agent-Key' = $config.agent_key } -TimeoutSec 120

    Write-Log ("Check-in accepted (asset id {0}{1})." -f $response.asset_id, $(if ($response.created) { ', new asset' } else { '' }))

    # The portal owns the schedule; adopt a changed interval on the next run.
    if ($response.interval_minutes -and [int]$response.interval_minutes -ne [int]$config.interval_minutes) {
        Write-Log ("Portal changed the interval to {0} minute(s); updating the scheduled task." -f $response.interval_minutes)
        $config.interval_minutes = [int]$response.interval_minutes
        $config | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8
        try {
            $task = Get-ScheduledTask -TaskName 'IT Asset Portal Agent' -ErrorAction Stop
            $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
                -RepetitionInterval (New-TimeSpan -Minutes $config.interval_minutes)
            Set-ScheduledTask -TaskName $task.TaskName -Trigger @(
                (New-ScheduledTaskTrigger -AtStartup), $trigger
            ) | Out-Null
        } catch {
            Write-Log "Could not update the scheduled task: $($_.Exception.Message)"
        }
    }
    exit 0
} catch {
    Write-Log "FAILED: $($_.Exception.Message)"
    exit 1
}
