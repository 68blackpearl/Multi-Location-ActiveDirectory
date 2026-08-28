<#
.SYNOPSIS
    Agentless hardware and software inventory of Windows machines over WMI/CIM.

.DESCRIPTION
    Called by the portal's scanner, but usable on its own. For each host it
    opens a CIM session (WSMan first, DCOM as a fallback) and collects the
    hardware, operating system, network, software, update, service and share
    detail the portal stores against the asset.

    Results are written as a JSON array - one object per host, each with an
    "ok" flag so failures are reported rather than silently dropped.

.PARAMETER ComputerName
    One or more hosts to scan. Accepts names or IP addresses.

.PARAMETER Username / .PARAMETER Password
    Optional credentials. Omit to scan as the account running the script.

.PARAMETER OutFile
    Where to write the JSON. Defaults to .\scan-windows.json

.PARAMETER Include
    Which optional sections to gather. Any of: software, updates, services,
    shares, monitors, localusers, startup, printers, devices, bitlocker,
    security, events, environment. Or "all" for everything.

    Defaults to software and updates - the two that matter most and cost the
    least. "events" and "devices" are the slowest, so leave them out of a
    whole-subnet sweep unless you want them.

.EXAMPLE
    .\Scan-Windows.ps1 -ComputerName PC-0001,PC-0002 -OutFile C:\temp\scan.json

.EXAMPLE
    .\Scan-Windows.ps1 -ComputerName 10.0.0.21 -Username CORP\svc-scan `
        -Password 'S3cret!' -Include software,updates,services
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string[]] $ComputerName,

    [string]   $Username,
    [string]   $Password,
    [string]   $OutFile = (Join-Path $PSScriptRoot 'scan-windows.json'),
    [string[]] $Include = @('software', 'updates'),
    [int]      $TimeoutSeconds = 45
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$ProgressPreference = 'SilentlyContinue'

<#
    Normalise list parameters.

    powershell.exe -File does NOT split "a,b" into an array for a [string[]]
    parameter - it binds the whole thing as one string. Left alone, a batch of
    hosts becomes a single nonsense host name and every scan fails with
    "RPC server is unavailable". Split explicitly so both forms work.
#>
function Split-List($Value) {
    return @($Value) |
        ForEach-Object { "$_" -split ',' } |
        ForEach-Object { $_.Trim() } |
        Where-Object { $_ }
}

$ComputerName = @(Split-List $ComputerName)
$Include      = @(Split-List $Include)

if (-not $ComputerName.Count) { throw 'No computer names were supplied.' }

$ALL_SECTIONS = 'software', 'updates', 'services', 'shares', 'monitors', 'localusers',
                'startup', 'printers', 'devices', 'bitlocker', 'security', 'events', 'environment'

if ($Include -contains 'all') { $Include = $ALL_SECTIONS }

$wants = @{}
foreach ($section in $Include) { $wants[$section.ToLower()] = $true }

$credential = $null
if ($Username -and $Password) {
    $secure = ConvertTo-SecureString $Password -AsPlainText -Force
    $credential = New-Object System.Management.Automation.PSCredential($Username, $secure)
}

# --------------------------------------------------------------- helpers ---

function Get-Value($Object, [string] $Name) {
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

# Win32_SystemEnclosure ChassisTypes -> a form factor the portal understands.
$chassisMap = @{
    3 = 'desktop'; 4 = 'desktop'; 5 = 'desktop'; 6 = 'desktop'; 7 = 'desktop'; 15 = 'desktop'; 16 = 'desktop'
    8 = 'laptop';  9 = 'laptop'; 10 = 'laptop'; 11 = 'laptop'; 12 = 'laptop'; 14 = 'laptop'; 18 = 'laptop'; 21 = 'laptop'; 31 = 'laptop'
    13 = 'all_in_one'; 17 = 'server'; 23 = 'server'; 28 = 'server'; 29 = 'server'
    30 = 'tablet'; 32 = 'tablet'
    24 = 'workstation'; 25 = 'workstation'; 26 = 'workstation'
}

function Resolve-Chassis($Types) {
    if ($null -eq $Types) { return $null }
    foreach ($t in @($Types)) {
        $key = [int]$t
        if ($chassisMap.ContainsKey($key)) { return $chassisMap[$key] }
    }
    return 'other'
}

$memoryFormFactor = @{ 8 = 'DIMM'; 12 = 'SODIMM'; 13 = 'SRIMM'; 0 = 'Unknown' }
$memoryType = @{
    20 = 'DDR'; 21 = 'DDR2'; 22 = 'DDR2 FB-DIMM'; 24 = 'DDR3'; 26 = 'DDR4'; 34 = 'DDR5'; 0 = 'Unknown'
}

# Registry hives / roots for the installed-software sweep.
$HKLM = 2147483650
$UNINSTALL_PATHS = @(
    'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
    'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)

<#
    Installed software over DCOM using the StdRegProv WMI provider. Slower than
    a WinRM round trip because every value is its own call, but it is the only
    option when WinRM is switched off - which is the common case on desktops.
#>
function Get-SoftwareViaRegistry($Session) {
    $apps = @()
    foreach ($path in $UNINSTALL_PATHS) {
        $keys = $null
        try {
            $keys = Invoke-CimMethod -CimSession $Session -Namespace 'root\cimv2' -ClassName 'StdRegProv' `
                -MethodName 'EnumKey' -Arguments @{ hDefKey = [uint32]$HKLM; sSubKeyName = $path }
        } catch { continue }

        if ($null -eq $keys -or $null -eq (Get-Value $keys 'sNames')) { continue }

        foreach ($key in $keys.sNames) {
            $full = "$path\$key"
            try {
                $name = (Invoke-CimMethod -CimSession $Session -Namespace 'root\cimv2' -ClassName 'StdRegProv' `
                    -MethodName 'GetStringValue' -Arguments @{ hDefKey = [uint32]$HKLM; sSubKeyName = $full; sValueName = 'DisplayName' }).sValue
                if ([string]::IsNullOrWhiteSpace($name)) { continue }

                $systemComponent = (Invoke-CimMethod -CimSession $Session -Namespace 'root\cimv2' -ClassName 'StdRegProv' `
                    -MethodName 'GetDWORDValue' -Arguments @{ hDefKey = [uint32]$HKLM; sSubKeyName = $full; sValueName = 'SystemComponent' }).uValue
                if ($systemComponent -eq 1) { continue }

                $version = (Invoke-CimMethod -CimSession $Session -Namespace 'root\cimv2' -ClassName 'StdRegProv' `
                    -MethodName 'GetStringValue' -Arguments @{ hDefKey = [uint32]$HKLM; sSubKeyName = $full; sValueName = 'DisplayVersion' }).sValue
                $publisher = (Invoke-CimMethod -CimSession $Session -Namespace 'root\cimv2' -ClassName 'StdRegProv' `
                    -MethodName 'GetStringValue' -Arguments @{ hDefKey = [uint32]$HKLM; sSubKeyName = $full; sValueName = 'Publisher' }).sValue
                $installDate = (Invoke-CimMethod -CimSession $Session -Namespace 'root\cimv2' -ClassName 'StdRegProv' `
                    -MethodName 'GetStringValue' -Arguments @{ hDefKey = [uint32]$HKLM; sSubKeyName = $full; sValueName = 'InstallDate' }).sValue
                $location = (Invoke-CimMethod -CimSession $Session -Namespace 'root\cimv2' -ClassName 'StdRegProv' `
                    -MethodName 'GetStringValue' -Arguments @{ hDefKey = [uint32]$HKLM; sSubKeyName = $full; sValueName = 'InstallLocation' }).sValue
                $size = (Invoke-CimMethod -CimSession $Session -Namespace 'root\cimv2' -ClassName 'StdRegProv' `
                    -MethodName 'GetDWORDValue' -Arguments @{ hDefKey = [uint32]$HKLM; sSubKeyName = $full; sValueName = 'EstimatedSize' }).uValue

                $uninstall = (Invoke-CimMethod -CimSession $Session -Namespace 'root\cimv2' -ClassName 'StdRegProv' `
                    -MethodName 'GetStringValue' -Arguments @{ hDefKey = [uint32]$HKLM; sSubKeyName = $full; sValueName = 'UninstallString' }).sValue
                $quiet = (Invoke-CimMethod -CimSession $Session -Namespace 'root\cimv2' -ClassName 'StdRegProv' `
                    -MethodName 'GetStringValue' -Arguments @{ hDefKey = [uint32]$HKLM; sSubKeyName = $full; sValueName = 'QuietUninstallString' }).sValue

                $iso = $null
                if ($installDate -match '^\d{8}$') {
                    $iso = "$($installDate.Substring(0,4))-$($installDate.Substring(4,2))-$($installDate.Substring(6,2))"
                }

                # An MSI's registry key name is its ProductCode GUID, which is
                # all msiexec needs for a silent uninstall.
                $productCode = $null
                if ($key -match '^\{[0-9A-Fa-f-]{36}\}$') { $productCode = $key }

                $apps += [ordered]@{
                    name                    = $name.Trim()
                    version                 = $version
                    publisher               = $publisher
                    install_date            = $iso
                    install_location        = $location
                    size_bytes              = if ($size) { [int64]$size * 1024 } else { $null }
                    architecture            = if ($path -like '*WOW6432Node*') { 'x86' } else { 'x64' }
                    package_type            = 'msi/exe'
                    registry_key            = $key
                    product_code            = $productCode
                    uninstall_string        = $uninstall
                    quiet_uninstall_string  = $quiet
                }
            } catch { continue }
        }
    }
    return $apps
}

<#
    Who last used this machine.

    Win32_ComputerSystem.UserName only reports somebody sitting at the console
    right now, so an overnight scan of a locked or logged-out estate returns
    nothing. Win32_UserProfile keeps the last-used time per profile, which
    answers "who uses this PC" even when the machine is idle.

    Returns @{ name = 'DOMAIN\user'; at = '2026-08-28 02:34:16' } or $null.
#>
function Get-LastInteractiveUser($Session) {
    try {
        $profiles = @(Get-CimInstance -CimSession $Session -ClassName Win32_UserProfile `
            -Filter 'Special = false AND Loaded = false OR Special = false' -ErrorAction Stop)
    } catch {
        return $null
    }

    $best = $null
    foreach ($p in $profiles) {
        $sid = Get-Value $p 'SID'
        if (-not $sid) { continue }
        # Skip the built-in service SIDs; real accounts are S-1-5-21-*.
        if ($sid -notlike 'S-1-5-21-*') { continue }
        $used = Get-Value $p 'LastUseTime'
        if (-not $used) { continue }
        if ($null -eq $best -or [datetime]$used -gt [datetime](Get-Value $best 'LastUseTime')) { $best = $p }
    }
    if ($null -eq $best) { return $null }

    $sid = Get-Value $best 'SID'
    $name = $sid
    try {
        $name = (New-Object System.Security.Principal.SecurityIdentifier($sid)).Translate(
            [System.Security.Principal.NTAccount]).Value
    } catch {
        # Translation needs a domain lookup; fall back to the profile folder.
        $path = Get-Value $best 'LocalPath'
        if ($path) { $name = Split-Path $path -Leaf }
    }

    return @{ name = $name; at = ConvertTo-Iso (Get-Value $best 'LastUseTime') }
}

# The fast path: one remote script block instead of hundreds of WMI calls.
function Get-SoftwareViaRemoting([string] $Target, $Credential) {
    $block = {
        $roots = @(
            'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
            'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
        )
        Get-ItemProperty $roots -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -and -not $_.SystemComponent } |
            ForEach-Object {
                $iso = $null
                if ($_.InstallDate -match '^\d{8}$') {
                    $iso = "$($_.InstallDate.Substring(0,4))-$($_.InstallDate.Substring(4,2))-$($_.InstallDate.Substring(6,2))"
                }
                $key = Split-Path $_.PSPath -Leaf
                $productCode = $null
                if ($key -match '^\{[0-9A-Fa-f-]{36}\}$') { $productCode = $key }

                [pscustomobject]@{
                    name                   = $_.DisplayName
                    version                = $_.DisplayVersion
                    publisher              = $_.Publisher
                    install_date           = $iso
                    install_location       = $_.InstallLocation
                    size_bytes             = if ($_.EstimatedSize) { [int64]$_.EstimatedSize * 1024 } else { $null }
                    architecture           = if ($_.PSPath -like '*WOW6432Node*') { 'x86' } else { 'x64' }
                    package_type           = 'msi/exe'
                    registry_key           = $key
                    product_code           = $productCode
                    uninstall_string       = $_.UninstallString
                    quiet_uninstall_string = $_.QuietUninstallString
                }
            }
    }

    $args = @{ ComputerName = $Target; ScriptBlock = $block; ErrorAction = 'Stop' }
    if ($Credential) { $args['Credential'] = $Credential }
    return Invoke-Command @args
}

# ------------------------------------------------------------- main loop ---

$results = @()

foreach ($target in $ComputerName) {
    $started = Get-Date
    $record = [ordered]@{
        host      = $target
        ok        = $false
        error     = $null
        protocol  = $null
        scanned_at = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    }

    $session = $null
    $usedWsman = $false

    # --- open a session, preferring WSMan and falling back to DCOM ---------
    foreach ($protocol in @('Wsman', 'Dcom')) {
        try {
            $optionArgs = @{ Protocol = $protocol }
            $sessionOption = New-CimSessionOption @optionArgs
            $sessionArgs = @{
                ComputerName  = $target
                SessionOption = $sessionOption
                OperationTimeoutSec = $TimeoutSeconds
                ErrorAction   = 'Stop'
            }
            if ($credential) { $sessionArgs['Credential'] = $credential }

            $session = New-CimSession @sessionArgs
            # Prove the session actually works before committing to it.
            Get-CimInstance -CimSession $session -ClassName Win32_OperatingSystem -ErrorAction Stop | Out-Null
            $record.protocol = $protocol
            $usedWsman = ($protocol -eq 'Wsman')
            break
        } catch {
            if ($session) { Remove-CimSession $session -ErrorAction SilentlyContinue; $session = $null }
            $record.error = $_.Exception.Message
        }
    }

    if (-not $session) {
        $record.error = "Could not open a WMI session. $($record.error)"
        $record.duration_ms = [int]((Get-Date) - $started).TotalMilliseconds
        $results += $record
        continue
    }

    try {
        $cs   = Get-CimInstance -CimSession $session -ClassName Win32_ComputerSystem   -ErrorAction Stop
        $os   = Get-CimInstance -CimSession $session -ClassName Win32_OperatingSystem  -ErrorAction Stop
        $bios = Get-CimInstance -CimSession $session -ClassName Win32_BIOS             -ErrorAction SilentlyContinue
        $encl = Get-CimInstance -CimSession $session -ClassName Win32_SystemEnclosure  -ErrorAction SilentlyContinue | Select-Object -First 1
        $cpus = @(Get-CimInstance -CimSession $session -ClassName Win32_Processor      -ErrorAction SilentlyContinue)
        $mem  = @(Get-CimInstance -CimSession $session -ClassName Win32_PhysicalMemory -ErrorAction SilentlyContinue)
        $memArray = @(Get-CimInstance -CimSession $session -ClassName Win32_PhysicalMemoryArray -ErrorAction SilentlyContinue)
        $disks = @(Get-CimInstance -CimSession $session -ClassName Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction SilentlyContinue)
        $drives = @(Get-CimInstance -CimSession $session -ClassName Win32_DiskDrive -ErrorAction SilentlyContinue)
        $nics = @(Get-CimInstance -CimSession $session -ClassName Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=true' -ErrorAction SilentlyContinue)
        $video = @(Get-CimInstance -CimSession $session -ClassName Win32_VideoController -ErrorAction SilentlyContinue)

        $bootTime = Get-Value $os 'LastBootUpTime'
        $uptime = $null
        if ($bootTime) { try { $uptime = [int]((Get-Date) - [datetime]$bootTime).TotalSeconds } catch { $uptime = $null } }

        $totalSlots = 0
        foreach ($a in $memArray) { $slots = Get-Value $a 'MemoryDevices'; if ($slots) { $totalSlots += [int]$slots } }

        $diskTotal = 0; $diskFree = 0
        foreach ($d in $disks) {
            $size = Get-Value $d 'Size'; $free = Get-Value $d 'FreeSpace'
            if ($size) { $diskTotal += [int64]$size }
            if ($free) { $diskFree += [int64]$free }
        }

        $coreSum = 0; $logicalSum = 0
        foreach ($c in $cpus) {
            $cores = Get-Value $c 'NumberOfCores'; if ($cores) { $coreSum += [int]$cores }
            $logical = Get-Value $c 'NumberOfLogicalProcessors'; if ($logical) { $logicalSum += [int]$logical }
        }

        $model = Get-Value $cs 'Model'
        $manufacturer = Get-Value $cs 'Manufacturer'
        $isVirtual = $false
        if ($model -match 'Virtual|VMware|KVM|Bochs|QEMU|Xen' -or $manufacturer -match 'VMware|Microsoft Corporation|innotek|QEMU|Xen') {
            if ($model -match 'Virtual|VMware|KVM|QEMU|Xen' -or $manufacturer -match 'VMware|innotek|QEMU|Xen') { $isVirtual = $true }
        }

        # Whoever is at the console now, else whoever used it most recently.
        $consoleUser = Get-Value $cs 'UserName'
        $lastUser = $null
        $lastUserAt = $null
        if ($consoleUser) {
            $lastUser = $consoleUser
        } else {
            $recent = Get-LastInteractiveUser -Session $session
            if ($recent) {
                $lastUser = $recent.name
                $lastUserAt = $recent.at
            }
        }

        $record.system = [ordered]@{
            name            = Get-Value $cs 'Name'
            domain          = Get-Value $cs 'Domain'
            part_of_domain  = Get-Value $cs 'PartOfDomain'
            workgroup       = Get-Value $cs 'Workgroup'
            manufacturer    = $manufacturer
            model           = $model
            system_sku      = Get-Value $cs 'SystemSKUNumber'
            logged_on_user  = $lastUser
            logged_on_at    = $lastUserAt
            console_user    = $consoleUser
            memory_bytes    = Get-Value $cs 'TotalPhysicalMemory'
            chassis         = Resolve-Chassis (Get-Value $encl 'ChassisTypes')
            asset_tag       = Get-Value $encl 'SMBIOSAssetTag'
            serial_number   = Get-Value $bios 'SerialNumber'
            is_virtual      = $isVirtual
            uptime_seconds  = $uptime
        }

        $record.os = [ordered]@{
            caption       = Get-Value $os 'Caption'
            version       = Get-Value $os 'Version'
            build         = Get-Value $os 'BuildNumber'
            architecture  = Get-Value $os 'OSArchitecture'
            install_date  = ConvertTo-Iso (Get-Value $os 'InstallDate')
            last_boot     = ConvertTo-Iso $bootTime
            service_pack  = Get-Value $os 'ServicePackMajorVersion'
            serial_number = Get-Value $os 'SerialNumber'
        }

        $record.bios = [ordered]@{
            vendor        = Get-Value $bios 'Manufacturer'
            version       = Get-Value $bios 'SMBIOSBIOSVersion'
            release_date  = ConvertTo-Iso (Get-Value $bios 'ReleaseDate')
            serial_number = Get-Value $bios 'SerialNumber'
        }

        $record.cpu_summary = [ordered]@{
            name       = Get-Value ($cpus | Select-Object -First 1) 'Name'
            count      = $cpus.Count
            cores      = $coreSum
            logical    = $logicalSum
            speed_mhz  = Get-Value ($cpus | Select-Object -First 1) 'MaxClockSpeed'
        }

        $record.processors = @()
        foreach ($c in $cpus) {
            $record.processors += [ordered]@{
                name         = Get-Value $c 'Name'
                manufacturer = Get-Value $c 'Manufacturer'
                cores        = Get-Value $c 'NumberOfCores'
                logical      = Get-Value $c 'NumberOfLogicalProcessors'
                speed_mhz    = Get-Value $c 'MaxClockSpeed'
                socket       = Get-Value $c 'SocketDesignation'
                architecture = Get-Value $c 'AddressWidth'
            }
        }

        $record.memory_slots_total = $totalSlots
        $record.memory_slots_used  = $mem.Count
        $record.memory = @()
        foreach ($m in $mem) {
            $ff = Get-Value $m 'FormFactor'
            $mt = Get-Value $m 'SMBIOSMemoryType'
            $record.memory += [ordered]@{
                slot           = Get-Value $m 'DeviceLocator'
                capacity_bytes = Get-Value $m 'Capacity'
                speed_mhz      = Get-Value $m 'Speed'
                manufacturer   = Get-Value $m 'Manufacturer'
                part_number    = Get-Value $m 'PartNumber'
                serial_number  = Get-Value $m 'SerialNumber'
                form_factor    = if ($null -ne $ff -and $memoryFormFactor.ContainsKey([int]$ff)) { $memoryFormFactor[[int]$ff] } else { $null }
                memory_type    = if ($null -ne $mt -and $memoryType.ContainsKey([int]$mt)) { $memoryType[[int]$mt] } else { $null }
            }
        }

        $record.disk_total_bytes = $diskTotal
        $record.disk_free_bytes  = $diskFree
        $record.disks = @()
        foreach ($d in $disks) {
            $record.disks += [ordered]@{
                drive       = Get-Value $d 'DeviceID'
                label       = Get-Value $d 'VolumeName'
                file_system = Get-Value $d 'FileSystem'
                size_bytes  = Get-Value $d 'Size'
                free_bytes  = Get-Value $d 'FreeSpace'
            }
        }
        foreach ($d in $drives) {
            $record.disks += [ordered]@{
                drive          = $null
                model          = Get-Value $d 'Model'
                serial_number  = Get-Value $d 'SerialNumber'
                media_type     = Get-Value $d 'MediaType'
                interface_type = Get-Value $d 'InterfaceType'
                size_bytes     = Get-Value $d 'Size'
            }
        }

        $record.network = @()
        foreach ($n in $nics) {
            $ips = Get-Value $n 'IPAddress'
            $record.network += [ordered]@{
                name          = Get-Value $n 'Description'
                mac_address   = Get-Value $n 'MACAddress'
                ip_addresses  = if ($ips) { (@($ips) -join ', ') } else { $null }
                subnet        = if (Get-Value $n 'IPSubnet') { (@(Get-Value $n 'IPSubnet') -join ', ') } else { $null }
                gateway       = if (Get-Value $n 'DefaultIPGateway') { (@(Get-Value $n 'DefaultIPGateway') -join ', ') } else { $null }
                dns_servers   = if (Get-Value $n 'DNSServerSearchOrder') { (@(Get-Value $n 'DNSServerSearchOrder') -join ', ') } else { $null }
                dhcp_enabled  = Get-Value $n 'DHCPEnabled'
                dhcp_server   = Get-Value $n 'DHCPServer'
            }
        }

        $record.video = @()
        foreach ($v in $video) {
            $h = Get-Value $v 'CurrentHorizontalResolution'
            $vv = Get-Value $v 'CurrentVerticalResolution'
            $record.video += [ordered]@{
                name           = Get-Value $v 'Name'
                ram_bytes      = Get-Value $v 'AdapterRAM'
                driver_version = Get-Value $v 'DriverVersion'
                resolution     = if ($h -and $vv) { "$h x $vv" } else { $null }
            }
        }

        # --- TPM and Secure Boot -------------------------------------------
        try {
            $tpm = Get-CimInstance -CimSession $session -Namespace 'root\cimv2\security\microsofttpm' `
                -ClassName Win32_Tpm -ErrorAction Stop | Select-Object -First 1
            $record.tpm_version = Get-Value $tpm 'SpecVersion'
        } catch { $record.tpm_version = $null }

        try {
            $sb = Invoke-CimMethod -CimSession $session -Namespace 'root\cimv2' -ClassName 'StdRegProv' `
                -MethodName 'GetDWORDValue' -Arguments @{
                    hDefKey = [uint32]$HKLM
                    sSubKeyName = 'SYSTEM\CurrentControlSet\Control\SecureBoot\State'
                    sValueName = 'UEFISecureBootEnabled'
                } -ErrorAction Stop
            $record.secure_boot = ($sb.uValue -eq 1)
        } catch { $record.secure_boot = $null }

        # --- optional sections ---------------------------------------------
        if ($wants['monitors']) {
            $record.monitors = @()
            try {
                $screens = @(Get-CimInstance -CimSession $session -Namespace 'root\wmi' -ClassName WmiMonitorID -ErrorAction Stop)
                foreach ($s in $screens) {
                    $decode = {
                        param($codes)
                        if (-not $codes) { return $null }
                        $text = ($codes | Where-Object { $_ -gt 0 } | ForEach-Object { [char]$_ }) -join ''
                        if ([string]::IsNullOrWhiteSpace($text)) { return $null }
                        return $text.Trim()
                    }
                    $record.monitors += [ordered]@{
                        manufacturer  = & $decode (Get-Value $s 'ManufacturerName')
                        model         = & $decode (Get-Value $s 'UserFriendlyName')
                        serial_number = & $decode (Get-Value $s 'SerialNumberID')
                        year          = Get-Value $s 'YearOfManufacture'
                    }
                }
            } catch { }
        }

        if ($wants['updates']) {
            $record.updates = @()
            try {
                $hotfixes = @(Get-CimInstance -CimSession $session -ClassName Win32_QuickFixEngineering -ErrorAction Stop)
                foreach ($h in $hotfixes) {
                    $record.updates += [ordered]@{
                        hotfix_id    = Get-Value $h 'HotFixID'
                        description  = Get-Value $h 'Description'
                        installed_on = ConvertTo-Iso (Get-Value $h 'InstalledOn')
                        installed_by = Get-Value $h 'InstalledBy'
                    }
                }
            } catch { }
        }

        if ($wants['services']) {
            $record.services = @()
            try {
                $services = @(Get-CimInstance -CimSession $session -ClassName Win32_Service -ErrorAction Stop)
                foreach ($s in $services) {
                    $record.services += [ordered]@{
                        name         = Get-Value $s 'Name'
                        display_name = Get-Value $s 'DisplayName'
                        state        = Get-Value $s 'State'
                        start_mode   = Get-Value $s 'StartMode'
                        account      = Get-Value $s 'StartName'
                        path         = Get-Value $s 'PathName'
                    }
                }
            } catch { }
        }

        if ($wants['shares']) {
            $record.shares = @()
            try {
                $shares = @(Get-CimInstance -CimSession $session -ClassName Win32_Share -ErrorAction Stop)
                foreach ($s in $shares) {
                    $record.shares += [ordered]@{
                        name        = Get-Value $s 'Name'
                        path        = Get-Value $s 'Path'
                        description = Get-Value $s 'Description'
                    }
                }
            } catch { }
        }

        if ($wants['localusers']) {
            $record.local_users = @()
            try {
                $accounts = @(Get-CimInstance -CimSession $session -ClassName Win32_UserAccount -Filter 'LocalAccount=true' -ErrorAction Stop)
                foreach ($a in $accounts) {
                    $record.local_users += [ordered]@{
                        name      = Get-Value $a 'Name'
                        full_name = Get-Value $a 'FullName'
                        disabled  = Get-Value $a 'Disabled'
                    }
                }
            } catch { }
        }

        if ($wants['startup']) {
            $record.startup = @()
            try {
                foreach ($s in @(Get-CimInstance -CimSession $session -ClassName Win32_StartupCommand -ErrorAction Stop)) {
                    $record.startup += [ordered]@{
                        name     = Get-Value $s 'Name'
                        command  = Get-Value $s 'Command'
                        location = Get-Value $s 'Location'
                        run_as   = Get-Value $s 'User'
                    }
                }
            } catch { }
        }

        if ($wants['printers']) {
            $record.printers = @()
            try {
                foreach ($p in @(Get-CimInstance -CimSession $session -ClassName Win32_Printer -ErrorAction Stop)) {
                    $record.printers += [ordered]@{
                        name       = Get-Value $p 'Name'
                        driver     = Get-Value $p 'DriverName'
                        port       = Get-Value $p 'PortName'
                        is_default = Get-Value $p 'Default'
                        is_network = Get-Value $p 'Network'
                        status     = Get-Value $p 'PrinterStatus'
                    }
                }
            } catch { }
        }

        if ($wants['devices']) {
            $record.devices = @()
            try {
                # Only the classes worth inventorying - the full PnP list runs
                # to hundreds of rows of little interest.
                $wanted = 'USB', 'DiskDrive', 'Monitor', 'Media', 'Camera', 'Bluetooth', 'SmartCardReader', 'Biometric'
                foreach ($d in @(Get-CimInstance -CimSession $session -ClassName Win32_PnPEntity -ErrorAction Stop)) {
                    $class = Get-Value $d 'PNPClass'
                    if (-not $class -or $wanted -notcontains $class) { continue }
                    $record.devices += [ordered]@{
                        name         = Get-Value $d 'Name'
                        device_class = $class
                        manufacturer = Get-Value $d 'Manufacturer'
                        device_id    = Get-Value $d 'DeviceID'
                        status       = Get-Value $d 'Status'
                    }
                }
            } catch { }
        }

        if ($wants['bitlocker']) {
            $record.volumes = @()
            try {
                $vols = @(Get-CimInstance -CimSession $session -Namespace 'root\cimv2\security\microsoftvolumeencryption' `
                    -ClassName Win32_EncryptableVolume -ErrorAction Stop)
                foreach ($v in $vols) {
                    $statusMap = @{ 0 = 'Off'; 1 = 'On'; 2 = 'Unknown' }
                    $methodMap = @{ 0 = 'None'; 1 = 'AES 128 with Diffuser'; 2 = 'AES 256 with Diffuser'
                                    3 = 'AES 128'; 4 = 'AES 256'; 6 = 'Hardware'; 7 = 'XTS-AES 128'; 8 = 'XTS-AES 256' }
                    $prot = Get-Value $v 'ProtectionStatus'
                    $meth = Get-Value $v 'EncryptionMethod'
                    $record.volumes += [ordered]@{
                        drive      = Get-Value $v 'DriveLetter'
                        protection = if ($null -ne $prot -and $statusMap.ContainsKey([int]$prot)) { $statusMap[[int]$prot] } else { 'Unknown' }
                        method     = if ($null -ne $meth -and $methodMap.ContainsKey([int]$meth)) { $methodMap[[int]$meth] } else { $null }
                        percentage = $null
                    }
                }
            } catch { }
        }

        if ($wants['security']) {
            $record.security = @()
            try {
                # SecurityCenter2 exists on desktop Windows, not on Server.
                foreach ($class in 'AntiVirusProduct', 'AntiSpywareProduct', 'FirewallProduct') {
                    $kind = switch ($class) {
                        'AntiVirusProduct'     { 'antivirus' }
                        'AntiSpywareProduct'   { 'antispyware' }
                        default                { 'firewall' }
                    }
                    try {
                        $items = @(Get-CimInstance -CimSession $session -Namespace 'root\SecurityCenter2' -ClassName $class -ErrorAction Stop)
                    } catch { continue }

                    foreach ($p in $items) {
                        # productState is a bit field: byte 2 = enabled, byte 3 = signatures current.
                        $state = Get-Value $p 'productState'
                        $enabled = $null; $current = $null
                        if ($null -ne $state) {
                            $hex = '{0:x6}' -f [int]$state
                            $enabled = ($hex.Substring(2, 2) -in '10', '11')
                            $current = ($hex.Substring(4, 2) -eq '00')
                        }
                        $record.security += [ordered]@{
                            product    = Get-Value $p 'displayName'
                            kind       = $kind
                            state      = if ($null -eq $state) { $null } else { "0x{0:x}" -f [int]$state }
                            enabled    = $enabled
                            up_to_date = $current
                        }
                    }
                }
            } catch { }
        }

        if ($wants['events']) {
            $record.events = @()
            try {
                # Errors from the last week, capped - a full event log dump
                # would be enormous and slow to fetch over WMI.
                $since = (Get-Date).AddDays(-7)
                $filter = "(LogFile='System' OR LogFile='Application') AND Type='Error'"
                $logs = @(Get-CimInstance -CimSession $session -ClassName Win32_NTLogEvent -Filter $filter `
                    -ErrorAction Stop | Sort-Object TimeGenerated -Descending | Select-Object -First 25)
                foreach ($e in $logs) {
                    $when = Get-Value $e 'TimeGenerated'
                    if ($when -and ([datetime]$when) -lt $since) { continue }
                    $message = Get-Value $e 'Message'
                    if ($message -and $message.Length -gt 400) { $message = $message.Substring(0, 400) }
                    $record.events += [ordered]@{
                        log_name  = Get-Value $e 'LogFile'
                        level     = Get-Value $e 'Type'
                        source    = Get-Value $e 'SourceName'
                        event_id  = Get-Value $e 'EventCode'
                        message   = $message
                        logged_at = ConvertTo-Iso $when
                    }
                }
            } catch { }
        }

        if ($wants['environment']) {
            $record.environment = @()
            try {
                foreach ($e in @(Get-CimInstance -CimSession $session -ClassName Win32_Environment -ErrorAction Stop)) {
                    $record.environment += [ordered]@{
                        name  = Get-Value $e 'Name'
                        value = Get-Value $e 'VariableValue'
                        scope = if (Get-Value $e 'SystemVariable') { 'system' } else { 'user' }
                    }
                }
            } catch { }
        }

        if ($wants['software']) {
            $record.software = @()
            $gathered = $false
            if ($usedWsman) {
                try {
                    $apps = @(Get-SoftwareViaRemoting -Target $target -Credential $credential)
                    foreach ($a in $apps) {
                        $record.software += [ordered]@{
                            name                   = Get-Value $a 'name'
                            version                = Get-Value $a 'version'
                            publisher              = Get-Value $a 'publisher'
                            install_date           = Get-Value $a 'install_date'
                            install_location       = Get-Value $a 'install_location'
                            size_bytes             = Get-Value $a 'size_bytes'
                            architecture           = Get-Value $a 'architecture'
                            package_type           = Get-Value $a 'package_type'
                            registry_key           = Get-Value $a 'registry_key'
                            product_code           = Get-Value $a 'product_code'
                            uninstall_string       = Get-Value $a 'uninstall_string'
                            quiet_uninstall_string = Get-Value $a 'quiet_uninstall_string'
                        }
                    }
                    $gathered = $true
                } catch { $gathered = $false }
            }
            if (-not $gathered) {
                try { $record.software = @(Get-SoftwareViaRegistry -Session $session) } catch { }
            }
        }

        $record.ok = $true
        $record.error = $null
    } catch {
        $record.error = $_.Exception.Message
    } finally {
        if ($session) { Remove-CimSession $session -ErrorAction SilentlyContinue }
    }

    $record.duration_ms = [int]((Get-Date) - $started).TotalMilliseconds
    $results += $record
}

# ------------------------------------------------------------------ write ---

$directory = Split-Path -Parent $OutFile
if ($directory -and -not (Test-Path $directory)) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
}

# Force an array so a single host still serialises as a JSON list, and write
# without a BOM - Windows PowerShell 5.1's "-Encoding UTF8" adds one, which
# JSON parsers reject.
$json = ConvertTo-Json -InputObject @($results) -Depth 8 -Compress
[System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))

$okCount = @($results | Where-Object { $_.ok }).Count
Write-Host "[scan-windows] $okCount of $($results.Count) host(s) scanned successfully -> $OutFile"
