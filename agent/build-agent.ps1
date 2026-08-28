<#
.SYNOPSIS
    Compiles the IT Asset Portal agent into a standalone .exe.

.DESCRIPTION
    Uses the C# compiler that ships with the .NET Framework, so nothing has to
    be installed to build this - no SDK, no WiX, no build tools. The result is
    a single executable that runs on any Windows with .NET Framework 4.x,
    which is every supported version.

    The portal calls this to produce a personalised installer with the server
    address and enrolment token compiled in, so whoever runs it only has to
    double-click.

.PARAMETER Server
    Portal base URL to bake in, e.g. http://portal.corp.local:3000

.PARAMETER Token
    Enrolment token to bake in.

.PARAMETER OutFile
    Where to write the .exe.

.EXAMPLE
    .\build-agent.ps1 -Server http://portal:3000 -Token abc123 -OutFile ITAssetAgent-Setup.exe
#>
[CmdletBinding()]
param(
    [string] $Server = '',
    [string] $Token = '',
    [string] $OutFile = (Join-Path $PSScriptRoot 'ITAssetAgent.exe'),
    [string] $Version = '1.0.0',

    # Off only for testing the scan logic from an ordinary shell. A real
    # installer must ask for elevation, or double-clicking it just fails.
    [switch] $NoElevation
)

$ErrorActionPreference = 'Stop'

$sourceFile = Join-Path $PSScriptRoot 'src\ITAssetAgent.cs'
if (-not (Test-Path $sourceFile)) { throw "Agent source not found at $sourceFile" }

# csc.exe ships with the .NET Framework; prefer the newest 4.x on the machine.
$csc = Get-ChildItem "$env:SystemRoot\Microsoft.NET\Framework64" -Filter csc.exe -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.DirectoryName -match 'v4\.' } |
    Sort-Object DirectoryName -Descending | Select-Object -First 1

if (-not $csc) {
    $csc = Get-ChildItem "$env:SystemRoot\Microsoft.NET\Framework" -Filter csc.exe -Recurse -ErrorAction SilentlyContinue |
        Where-Object { $_.DirectoryName -match 'v4\.' } |
        Sort-Object DirectoryName -Descending | Select-Object -First 1
}
if (-not $csc) {
    throw 'No .NET Framework 4.x C# compiler found. Install the .NET Framework 4.x developer files, or build the agent on another machine.'
}

# Substitute the build constants into a temporary copy of the source.
$source = Get-Content $sourceFile -Raw
$source = $source.Replace('@@SERVER@@', $Server.TrimEnd('/')).Replace('@@TOKEN@@', $Token)
$source = $source -replace 'public const string Version = "[^"]*";', "public const string Version = `"$Version`";"

$work = Join-Path ([System.IO.Path]::GetTempPath()) ("agentbuild-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work -Force | Out-Null

try {
    $tempSource = Join-Path $work 'ITAssetAgent.cs'
    [System.IO.File]::WriteAllText($tempSource, $source, (New-Object System.Text.UTF8Encoding($false)))

    # A manifest asking for elevation, so double-clicking prompts for UAC
    # rather than failing with "needs administrator" after the fact.
    $manifest = @'
<?xml version="1.0" encoding="utf-8"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="1.0.0.0" name="ITAssetPortal.Agent" />
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v2">
    <security>
      <requestedPrivileges xmlns="urn:schemas-microsoft-com:asm.v3">
        <requestedExecutionLevel level="requireAdministrator" uiAccess="false" />
      </requestedPrivileges>
    </security>
  </trustInfo>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application>
      <supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}" />
      <supportedOS Id="{1f676c76-80e1-4239-95bb-83d0f6d0da78}" />
    </application>
  </compatibility>
</assembly>
'@
    if ($NoElevation) {
        $manifest = $manifest.Replace('level="requireAdministrator"', 'level="asInvoker"')
    }
    $manifestFile = Join-Path $work 'app.manifest'
    [System.IO.File]::WriteAllText($manifestFile, $manifest, (New-Object System.Text.UTF8Encoding($false)))

    $assemblyInfo = @"
using System.Reflection;
[assembly: AssemblyTitle("IT Asset Portal Agent")]
[assembly: AssemblyDescription("Reports this machine's inventory to the IT Asset Portal")]
[assembly: AssemblyCompany("IT Asset Portal")]
[assembly: AssemblyProduct("IT Asset Portal Agent")]
[assembly: AssemblyVersion("$Version.0")]
[assembly: AssemblyFileVersion("$Version.0")]
"@
    $infoFile = Join-Path $work 'AssemblyInfo.cs'
    [System.IO.File]::WriteAllText($infoFile, $assemblyInfo, (New-Object System.Text.UTF8Encoding($false)))

    $arguments = @(
        '/nologo'
        '/target:exe'
        '/platform:anycpu'
        '/optimize+'
        "/win32manifest:$manifestFile"
        '/reference:System.dll'
        '/reference:System.Management.dll'
        "/out:$OutFile"
        $tempSource
        $infoFile
    )

    $output = & $csc.FullName @arguments 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "Compilation failed:`n$($output -join [Environment]::NewLine)"
    }

    $size = [math]::Round((Get-Item $OutFile).Length / 1KB, 1)
    Write-Host "Built $OutFile ($size KB)"
    if ($Server) { Write-Host "  portal baked in: $Server" }
    if ($Token)  { Write-Host "  token baked in:  $($Token.Substring(0, [Math]::Min(8, $Token.Length)))..." }
}
finally {
    Remove-Item -Path $work -Recurse -Force -ErrorAction SilentlyContinue
}
