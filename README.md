# IT Asset Portal

A self-hosted, Lansweeper-style IT asset management portal: it **discovers what
is on your network**, inventories the hardware and software agentlessly, and
keeps the full history of which person had which machine — across as many sites
as you have.

Runs on Node.js with a SQLite database. Two npm dependencies, no build step,
and nothing to compile.

---

## What it does

### Discovery and inventory

| Capability | How |
|---|---|
| Find everything on a subnet | TCP port sweep with reverse DNS and MAC-vendor lookup. No agent, no admin rights. |
| Inventory Windows machines | WMI/CIM over WSMan, falling back to DCOM. Hardware, OS, disks, memory, BIOS, TPM, monitors, updates, services, shares, local accounts and installed software. |
| Inventory Linux and macOS | One SSH round trip: hardware, disks, network and installed packages. |
| Printers and network gear | SNMP v1/v2c — system identity, plus printer toner/drum levels and page counts. |
| Classify what it found | Ports and SNMP identity decide whether something is a workstation, server, printer, switch, router, firewall, NAS, UPS or access point. |
| Keep it current | Targets can run on a schedule; the portal ships its own scheduler. |

### Agents

For anything the scanner cannot reach — laptops rarely on the office network,
machines with remote management switched off, sites with no route back here —
install the agent instead. It scans locally on a schedule and posts the result
out to the portal.

**Agents → Install an agent** builds you a ready-made installer. The portal
compiles `ITAssetAgent-Setup.exe` with its own address and that enrolment token
already inside it, so there is nothing to type on the machine itself: copy the
file over, right-click, **Run as administrator**, and the machine appears on the
dashboard within a minute — name, serial, CPU, memory, disks, network cards,
installed software, updates, services, startup items, printers and antivirus
status.

For a scripted or Group Policy rollout the same file takes switches:

```powershell
ITAssetAgent-Setup.exe --install --silent   # no dialogs, exit code 0 on success
ITAssetAgent.exe --status                   # what it knows and when it last reported
ITAssetAgent.exe --run                      # scan and report right now
ITAssetAgent.exe --uninstall                # remove the task and the folder
```

It installs to `C:\Program Files\ITAssetAgent`, registers a scheduled task
running as SYSTEM, opens no inbound port, and adds no firewall rule. Set
`ITASSETAGENT_HOME` to install somewhere else — useful for testing without
elevation. Logs go to `agent.log` beside the executable.

If you would rather read a script than run an executable, the PowerShell route
is still there, one disclosure down in the same dialog:

```powershell
iwr 'http://portal:3000/agent/install.ps1' -OutFile "$env:TEMP\install-agent.ps1"
& "$env:TEMP\install-agent.ps1" -Server 'http://portal:3000' -Token '<token>'
```

Enrolment tokens can be limited by use count and expiry, and revoked without
disturbing agents already reporting. Each agent gets its own key at enrolment,
so revoking a token never affects machines that already used it.

> **No `.msi` is produced.** Building one needs the WiX Toolset, which is not
> installed here, and the portal only uses what ships with Windows. The `.exe`
> is a single self-contained file and supports the silent switch, so it deploys
> through Group Policy (as a startup script), Intune or an RMM the same way an
> `.msi` would.

### Asset management

* Every device — computer, server, printer, switch — is an **asset** with its
  own page and a shareable URL (`#/asset/42?tab=hardware`): Summary, Hardware,
  Software, Windows, Network, Security, Devices, Event errors, Environment,
  Consumables, Custom fields, Groups & links, History, Deployments and Scan log.
* **Asset actions** — restart, shut down, sign out a user (with a warning and a
  countdown on their screen), Wake-on-LAN, run a PowerShell command and see its
  output, browse services and processes live and start/stop/restart or end them,
  plus an .rdp file and copyable commands for your own tools.
* **Custom fields** you define — cost centre, purchase order, supplier, lease
  end — that no scan or sync ever overwrites.
* **Groups**, either manual or rule-based (every printer, everything in
  Finance) that keep themselves correct as machines change.
* **Relationships** between assets: this VM runs on that host, this monitor
  belongs to that PC, this machine depends on that switch.
* **Software catalogue** across the whole estate: install counts per title,
  version spread, and one click to every machine running it.
* **Assignment history**: who has a machine now, who had it before, with start
  and end dates and reasons. Nothing is ever overwritten.
* **Active Directory sync** for users and computers, per site.
* Search and filter by location, department, type, OS, assignment, warranty,
  scan state, low disk, or installed software.
* CSV export on every list, a per-site dashboard, role-based portal accounts
  and a full activity log with field-level before/after diffs.

---

## Requirements

* **Node.js 22.5 or newer** (uses the built-in `node:sqlite`) — tested on Node 24.
* **Windows** for WMI scanning and Active Directory sync. Everything else —
  discovery, SNMP, SSH, the whole web portal — runs anywhere Node runs.
* Optional: the *Active Directory* PowerShell module (RSAT) for AD sync.
* To build the agent `.exe`, the .NET Framework compiler that ships with
  Windows (`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`). No SDK
  or Visual Studio needed. Without it the install dialog says so and falls back
  to the PowerShell installer.

```powershell
Add-WindowsCapability -Online -Name Rsat.ActiveDirectory.DS-LDS.Tools~~~~0.0.1.0
```

---

## Getting started

```powershell
npm install
npm start
```

Open <http://localhost:3000>. Double-clicking `start-portal.cmd` does the same
and prints the address — leave that window open, closing it stops the portal.

The first run creates `data/portal.db`, three placeholder locations and one
administrator account. The console prints the temporary password:

```
[seed] Created default portal account  ->  admin / ChangeMe#123
```

You must choose a new password at first sign-in.

### Try it with sample data

```powershell
npm run seed
```

Fills all three sites with users, computers, servers, printers and switches,
complete with scanned hardware, installed software and years of assignment
history. `npm run seed -- --reset` clears it first.

---

## Scanning your network

### 1. Add credentials (Network scanning → Scan credentials)

| Type | Needs | Notes |
|---|---|---|
| **Windows** | A domain account with local admin on the targets | Leave blank to scan as the account the portal runs under. |
| **SNMP** | The community string | v1 and v2c. See the limits below. |
| **SSH** | A username and a **private key file** | Key auth only — see the limits below. |

Secrets are encrypted at rest with AES-256-GCM and are never sent back to the
browser.

### 2. Add a scan target

A target is an address range plus the methods and credentials to use on it:

```
10.0.0.0/24              a whole subnet
10.0.0.1-10.0.0.254      an explicit range
10.0.0.1-50              short form
10.0.0.5, server01       single addresses and host names
```

The dialog previews how many addresses a range expands to before you save it.
Pick the methods (discovery / Windows / SNMP / SSH), the credentials to try, and
optionally a schedule.

### 3. Run it

**Run** on the target, or **Quick scan…** to try a range without saving it.
Progress is live: phase, percentage, hosts probed, hosts alive, assets created
and updated, and a per-host log of anything that failed and why.

A scan walks four phases:

1. **Discovery** — TCP probe of each address, reverse DNS, MAC vendor from ARP.
2. **SNMP** — identify anything that answers, and read printer consumables.
3. **Windows** — WMI inventory of everything that looks like Windows, in batches.
4. **SSH** — inventory of everything that looks like Linux or macOS.

Devices that answer but cannot be logged into are still recorded, with their
open ports — an unmanaged device on your network is exactly what you want to see.

### On a schedule

Targets with an interval run by themselves while the portal is up. For an
external scheduler:

```powershell
node scripts/run-scan.js                      # every enabled target
node scripts/run-scan.js "HQ workstations"    # named targets
node scripts/run-scan.js --range 10.0.0.0/24 --location HQ
```

Set `DISABLE_SCAN_SCHEDULER=true` to turn the built-in scheduler off if you
would rather drive everything from Task Scheduler.

### Scan a single machine

Open any asset and press **Scan now**. It picks the right method for the asset
type and refreshes it immediately.

---

## Known limits

These are real constraints, not bugs — worth knowing before you plan a rollout:

* **Remote actions and deployment need WinRM.** Inventory can fall back to
  DCOM, but running a program on a machine needs PowerShell remoting
  (`Enable-PSRemoting -Force`, or Group Policy). A machine without it is
  reported as unreachable rather than silently skipped.
* **Wake-on-LAN only crosses the portal server's own subnet**, unless your
  routers are configured to forward directed broadcasts. Most are not.
* **An agent's key travels in clear over plain HTTP.** Put the portal behind
  HTTPS before installing agents outside a trusted LAN.
* **SNMP v3 is not implemented.** v1 and v2c work. Devices set to v3-only will
  report as unreachable.
* **SSH is key-authentication only.** The OpenSSH client cannot accept a
  password without an interactive prompt, and `sshpass` does not exist on
  Windows. Point the credential at a passphrase-less private key file.
* **WMI needs the portal to run on Windows**, with DCOM (port 135 + dynamic
  RPC) or WinRM (5985) reachable and the firewall open. Machines that block
  both are recorded from the discovery sweep only.
* **Discovery is a TCP probe, not an ICMP ping.** A device that answers no TCP
  port at all — and many locked-down appliances answer none — will not be seen.
* **MAC vendor lookup covers common vendors**, not the full 35,000-entry IEEE
  registry. Add your own in `data/oui-extra.json` as `{"AA:BB:CC": "Vendor"}`.
* MAC addresses come from the local ARP cache, so they are only available for
  devices on the same broadcast domain as the portal server.

---

## Active Directory sync

Configure each site's domain controller and OUs under **Locations**, tick
"Allow this site to be synchronised", then use **Directory sync → Sync now**.

For a site the portal cannot reach, run the collector there and import the file:

```powershell
.\scripts\Get-ADInventory.ps1 `
    -Server dc01.branch1.corp.local `
    -UserSearchBase     "OU=Staff,DC=branch1,DC=corp,DC=local" `
    -ComputerSearchBase "OU=Workstations,DC=branch1,DC=corp,DC=local" `
    -OutFile C:\temp\branch1.json
```

Then **Directory sync → Import a JSON file**. On a schedule:

```powershell
node scripts/run-sync.js            # every sync-enabled location
node scripts/run-sync.js HQ BR1     # only these location codes
```

---

## How manual edits, AD and scans coexist

This is the rule that keeps the portal trustworthy:

* **Anything you edit by hand wins.** Editing a field on a scanned or synced
  record *pins* it; no later scan or sync will overwrite it. The record shows
  a "n field(s) pinned" badge, and **Unpin fields** hands control back.
* When a hand-created record is first matched to AD or a scan, the values you
  already typed are pinned automatically.
* Purchase date, warranty, asset tag, department, room and notes are portal-only
  — no scan ever touches them.
* **Nothing is ever deleted automatically.** Objects that stop appearing are
  reported, never removed, and assignment history is never destroyed.

An asset is matched to an existing record by serial number, then MAC address,
then name, then IP — so a machine keeps its history through a rename or a new
DHCP lease.

---

## Assignment history

An asset can be held by one person at a time. Each assignment is a dated record:

```
BR1-LT-0101   Farhan Garcia   13 Mar 2024 → present     (896 days)  "New starter"
BR1-LT-0101   Rosa Chen       02 Jan 2023 → 12 Mar 2024 (435 days)  "Hardware refresh"
```

* **Assign** opens a record. **Release** closes it — the record stays.
* **Reassign** closes the current one the day before the new one starts, so the
  timeline is contiguous.
* Overlapping ranges for the same asset are rejected.
* Deleting a user or asset that has history is refused; you are steered towards
  *Left* / *Retired* instead. Forcing it takes a second, explicit confirmation.

---

## Roles

| Role | Can do |
|---|---|
| **Viewer** | Search and read everything. Change nothing. |
| **Editor** | Add and edit assets, users and assignments; scan a single asset. |
| **Administrator** | Everything, plus locations, scan targets, credentials, AD sync and portal accounts. |

The last active administrator cannot be demoted, disabled or deleted.

---

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `HOST` | `0.0.0.0` | Interface to bind |
| `SESSION_SECRET` | random per start | **Set this in production** — otherwise a restart signs everybody out |
| `PORTAL_SECRET` | key file in `data/` | Master key for encrypting stored credentials |
| `INITIAL_ADMIN_PASSWORD` | `ChangeMe#123` | Temporary password for the seeded admin |
| `DATA_DIR` / `DB_FILE` | `./data` | Where the SQLite database lives |
| `SECURE_COOKIES` | `false` | Set `true` when serving over HTTPS |
| `TRUST_PROXY` | `false` | Set `true` behind IIS / nginx |
| `DISABLE_SCAN_SCHEDULER` | `false` | Turn off the built-in scan scheduler |
| `POWERSHELL_PATH` | `powershell.exe` | Override to use `pwsh` |
| `SSH_PATH` | `ssh` | Override the SSH client |

---

## Running it as a service

```powershell
nssm install ITAssetPortal "C:\Program Files\nodejs\node.exe" "D:\All Tools\AD Users & Computers\server.js"
nssm set ITAssetPortal AppDirectory "D:\All Tools\AD Users & Computers"
nssm set ITAssetPortal AppEnvironmentExtra SESSION_SECRET=... PORTAL_SECRET=... PORT=8080
nssm start ITAssetPortal
```

Run it under a domain service account that can read all your directories and
has local admin on the machines you want to inventory — then you can leave the
bind and scan credentials blank entirely.

Put it behind HTTPS before exposing it beyond a trusted network, and set
`SECURE_COOKIES=true` and `TRUST_PROXY=true`.

## Backups

Everything is in `data/portal.db`. Stop the service and copy the `data` folder.
`data/secret.key` decrypts the stored credentials — back it up with the
database and keep it just as private.

---

## Layout

```
server.js                  Express app, auth, error handling
src/
  db.js                    Schema, migrations, seed, password hashing
  auth.js                  Roles, sign-in, portal accounts
  audit.js                 Activity log
  adsync.js                AD sync engine and merge rules
  secrets.js               AES-256-GCM for stored credentials
  agent-build.js           Compiles the agent .exe on demand, caches the build
  deploy/index.js          Software install/uninstall over WinRM
  actions/index.js         Remote actions: power, services, processes, WoL
  session-store.js         SQLite-backed sessions
  helpers.js               Validation, paging, sorting, CSV
  scanner/
    index.js               Run orchestration and the scheduler
    targets.js             Range parsing (CIDR, ranges, host lists)
    discovery.js           TCP sweep, reverse DNS, ARP
    snmp.js                SNMP v1/v2c client (BER codec over UDP)
    windows.js             Bridge to the PowerShell WMI collector
    ssh.js                 Linux/macOS inventory over OpenSSH
    ingest.js              Merging scan results into assets
    oui.js                 MAC vendor lookup
  routes/                  locations, users, assets, software, scan, deploy,
                           actions, organise, agents, assignments, dashboard,
                           admin
agent/
  src/ITAssetAgent.cs      The agent itself - enrol, scan, report
  build-agent.ps1          Compiles it with the in-box csc.exe
  install-agent.ps1        PowerShell installer (the alternative route)
  agent.ps1                Script agent, for machines where the .exe is unwanted
public/
  index.html               App shell
  css/app.css              Styles, light and dark
  js/                      Router, API client, shared UI, one file per view
scripts/
  Get-ADInventory.ps1      AD collector (also usable standalone)
  Scan-Windows.ps1         WMI collector (also usable standalone)
  Invoke-Deployment.ps1    Installs/uninstalls a package on a remote machine
  Invoke-AssetAction.ps1   Carries out a remote action
  run-sync.js              Command-line AD sync
  run-scan.js              Command-line network scan
  seed-demo.js             Sample data
data/                      Database and encryption key (created at runtime)
```

## API

Every list endpoint accepts `q`, `location_id`, `page`, `limit`, `sort` and
`dir`; `/export` variants return CSV.

```
POST   /api/auth/login | logout | password       GET /api/auth/me
GET    /api/dashboard
GET    /api/locations                            POST/PUT/DELETE /api/locations/:id
GET    /api/users        /api/users/:id          POST/PUT/DELETE /api/users/:id
GET    /api/assets       /api/assets/:id         POST/PUT/DELETE /api/assets/:id
GET    /api/assets/facets
GET    /api/software     /api/software/detail?name=   /api/software/publishers
GET    /api/assignments  /api/assignments/:id     POST /api/assignments
PUT    /api/assignments/:id                       POST /api/assignments/:id/end
GET    /api/scan/capabilities | /targets | /credentials | /runs | /runs/:id
POST   /api/scan/run | /api/scan/targets/:id/run | /api/scan/asset/:id
POST   /api/scan/targets/preview                  POST /api/scan/runs/:id/cancel
GET    /api/admin/audit                           GET/POST/PUT/DELETE /api/admin/accounts
GET    /api/admin/sync/runs                       POST /api/admin/sync/run | /import
```
