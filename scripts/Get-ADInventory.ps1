<#
.SYNOPSIS
    Collects users and computers from an Active Directory domain and writes
    them to a JSON file for the AD Inventory Portal to import.

.DESCRIPTION
    Called automatically by the portal when you press "Sync now", but it is a
    normal standalone script - you can run it by hand on a domain-joined
    machine at a remote site and hand the resulting JSON file to the portal's
    "Import JSON" action. That is the usual approach when a branch office is
    not reachable from the portal server.

.PARAMETER Server
    Domain controller or domain name to query. Defaults to the current domain.

.PARAMETER UserSearchBase
    Distinguished name of the OU to read users from. Omit to search the whole
    domain.

.PARAMETER ComputerSearchBase
    Distinguished name of the OU to read computers from.

.PARAMETER AdUsername / .PARAMETER AdPassword
    Optional bind credentials. Omit both to use the identity the script is
    already running as (recommended - use a scheduled task under a service
    account instead of storing a password).

.PARAMETER OutFile
    Path of the JSON file to write. Defaults to .\ad-inventory.json

.PARAMETER IncludeDisabled
    Include accounts that are disabled in AD (they are recorded with a status
    of "disabled" rather than skipped).

.EXAMPLE
    .\Get-ADInventory.ps1 -Server dc01.branch1.corp.local `
        -UserSearchBase "OU=Staff,DC=branch1,DC=corp,DC=local" `
        -OutFile C:\temp\branch1.json
#>
[CmdletBinding()]
param(
    [string] $Server,
    [string] $UserSearchBase,
    [string] $ComputerSearchBase,
    [string] $AdUsername,
    [string] $AdPassword,
    [string] $OutFile = (Join-Path $PSScriptRoot 'ad-inventory.json'),
    [switch] $IncludeDisabled,
    [int]    $ResultPageSize = 500
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Write-Status([string] $Message) {
    Write-Host "[ad-sync] $Message"
}

if (-not (Get-Module -ListAvailable -Name ActiveDirectory)) {
    throw "The ActiveDirectory PowerShell module is not installed on this machine. Install RSAT: 'Add-WindowsCapability -Online -Name Rsat.ActiveDirectory.DS-LDS.Tools~~~~0.0.1.0'"
}
Import-Module ActiveDirectory -ErrorAction Stop

# ---------------------------------------------------------------- common args
$common = @{ ResultPageSize = $ResultPageSize }
if ($Server)     { $common['Server'] = $Server }

if ($AdUsername -and $AdPassword) {
    $secure = ConvertTo-SecureString $AdPassword -AsPlainText -Force
    $common['Credential'] = New-Object System.Management.Automation.PSCredential($AdUsername, $secure)
    Write-Status "Binding as $AdUsername"
} else {
    Write-Status "Binding as the current identity ($env:USERDOMAIN\$env:USERNAME)"
}

function ConvertTo-IsoDate($Value) {
    if ($null -eq $Value) { return $null }
    try { return ([datetime]$Value).ToString('yyyy-MM-dd HH:mm:ss') } catch { return $null }
}

function Get-Prop($Object, [string] $Name) {
    if ($null -eq $Object) { return $null }
    if ($Object.PSObject.Properties.Name -contains $Name) {
        $v = $Object.$Name
        if ($v -is [string] -and [string]::IsNullOrWhiteSpace($v)) { return $null }
        return $v
    }
    return $null
}

# Manager comes back as a DN; show the readable name instead.
function Resolve-ManagerName([string] $Dn) {
    if ([string]::IsNullOrWhiteSpace($Dn)) { return $null }
    try {
        $m = Get-ADObject -Identity $Dn -Properties displayName, name @common
        $name = Get-Prop $m 'displayName'
        if (-not $name) { $name = Get-Prop $m 'name' }
        return $name
    } catch {
        return $Dn
    }
}

# ---------------------------------------------------------------------- users
Write-Status 'Reading users...'

$userProps = @(
    'SamAccountName','UserPrincipalName','DisplayName','GivenName','Surname','mail',
    'Title','Department','Company','physicalDeliveryOfficeName','telephoneNumber','mobile',
    'Manager','Enabled','EmployeeID','ObjectGUID','DistinguishedName','LastLogonDate',
    'whenCreated','Description'
)

$userArgs = @{ Filter = '*'; Properties = $userProps } + $common
if ($UserSearchBase) { $userArgs['SearchBase'] = $UserSearchBase }

$managerCache = @{}
$users = @()

foreach ($u in (Get-ADUser @userArgs)) {
    $enabled = [bool](Get-Prop $u 'Enabled')
    if (-not $enabled -and -not $IncludeDisabled) { continue }

    $managerDn = Get-Prop $u 'Manager'
    $managerName = $null
    if ($managerDn) {
        if (-not $managerCache.ContainsKey($managerDn)) {
            $managerCache[$managerDn] = Resolve-ManagerName $managerDn
        }
        $managerName = $managerCache[$managerDn]
    }

    $phone = Get-Prop $u 'telephoneNumber'
    if (-not $phone) { $phone = Get-Prop $u 'mobile' }

    $status = 'disabled'
    if ($enabled) { $status = 'active' }

    $users += [ordered]@{
        username      = Get-Prop $u 'SamAccountName'
        upn           = Get-Prop $u 'UserPrincipalName'
        display_name  = Get-Prop $u 'DisplayName'
        first_name    = Get-Prop $u 'GivenName'
        last_name     = Get-Prop $u 'Surname'
        email         = Get-Prop $u 'mail'
        title         = Get-Prop $u 'Title'
        department    = Get-Prop $u 'Department'
        office        = Get-Prop $u 'physicalDeliveryOfficeName'
        phone         = $phone
        manager       = $managerName
        employee_id   = Get-Prop $u 'EmployeeID'
        status        = $status
        ad_guid       = [string](Get-Prop $u 'ObjectGUID')
        ad_dn         = Get-Prop $u 'DistinguishedName'
        ad_last_logon = ConvertTo-IsoDate (Get-Prop $u 'LastLogonDate')
    }
}

Write-Status "Collected $($users.Count) user(s)."

# ------------------------------------------------------------------ computers
Write-Status 'Reading computers...'

$computerProps = @(
    'Name','DNSHostName','OperatingSystem','OperatingSystemVersion','Description',
    'Enabled','ObjectGUID','DistinguishedName','LastLogonDate','Location','ManagedBy',
    'IPv4Address','whenCreated'
)

$computerArgs = @{ Filter = '*'; Properties = $computerProps } + $common
if ($ComputerSearchBase) { $computerArgs['SearchBase'] = $ComputerSearchBase }

$computers = @()

foreach ($c in (Get-ADComputer @computerArgs)) {
    $enabled = [bool](Get-Prop $c 'Enabled')
    if (-not $enabled -and -not $IncludeDisabled) { continue }

    $os = Get-Prop $c 'OperatingSystem'
    $deviceType = 'desktop'
    if ($os -and $os -match 'Server')  { $deviceType = 'server' }

    $computers += [ordered]@{
        name          = Get-Prop $c 'Name'
        dns_name      = Get-Prop $c 'DNSHostName'
        description   = Get-Prop $c 'Description'
        os            = $os
        os_version    = Get-Prop $c 'OperatingSystemVersion'
        room          = Get-Prop $c 'Location'
        device_type   = $deviceType
        ip_address    = Get-Prop $c 'IPv4Address'
        managed_by    = Get-Prop $c 'ManagedBy'
        ad_enabled    = $enabled
        ad_guid       = [string](Get-Prop $c 'ObjectGUID')
        ad_dn         = Get-Prop $c 'DistinguishedName'
        ad_last_logon = ConvertTo-IsoDate (Get-Prop $c 'LastLogonDate')
    }
}

Write-Status "Collected $($computers.Count) computer(s)."

# ---------------------------------------------------------------------- write
$sourceServer = $env:USERDNSDOMAIN
if ($Server) { $sourceServer = $Server }

$payload = [ordered]@{
    generated_at = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    server       = $sourceServer
    host         = $env:COMPUTERNAME
    users        = $users
    computers    = $computers
}

$directory = Split-Path -Parent $OutFile
if ($directory -and -not (Test-Path $directory)) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
}

# WriteAllText with an explicit no-BOM encoder: Windows PowerShell 5.1's
# "-Encoding UTF8" emits a byte-order mark, which JSON parsers reject.
$json = $payload | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Status "Wrote $OutFile"
