/*
 * IT Asset Portal agent.
 *
 * A single self-contained executable that installs itself, scans this machine
 * and reports the result to the portal. Built against the .NET Framework that
 * ships with Windows, so it needs nothing installed on the target - no
 * PowerShell module, no runtime download, no agent framework.
 *
 *   ITAssetAgent.exe                 install (double-click), then scan once
 *   ITAssetAgent.exe --install       same, without the dialogs
 *   ITAssetAgent.exe --run           scan and report (the scheduled task)
 *   ITAssetAgent.exe --scan          scan and print, without reporting
 *   ITAssetAgent.exe --uninstall     remove the task and the install folder
 *   ITAssetAgent.exe --status        show what is configured
 *
 * The server address and enrolment token are compiled in when the portal
 * builds the installer, so the downloaded file is ready to run.
 */

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Management;
using System.Net;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;

namespace ITAssetPortal
{
    internal static class Build
    {
        // Replaced by the portal when it builds a personalised installer.
        public const string Server = "@@SERVER@@";
        public const string Token = "@@TOKEN@@";
        public const string Version = "1.0.0";
        public const int DefaultIntervalMinutes = 240;
    }

    internal sealed class Config
    {
        public string Server;
        public string AgentKey;
        public int IntervalMinutes = Build.DefaultIntervalMinutes;

        private static string Dir
        {
            get
            {
                // ITASSETAGENT_HOME overrides the install location. Program
                // Files is right for a real deployment; this exists so the
                // agent can be exercised without elevation, and for the rare
                // site that keeps agents off the system drive.
                string custom = Environment.GetEnvironmentVariable("ITASSETAGENT_HOME");
                if (!string.IsNullOrEmpty(custom)) return custom;

                return Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                    "ITAssetAgent");
            }
        }

        public static string InstallDir { get { return Dir; } }
        public static string ConfigPath { get { return Path.Combine(Dir, "config.json"); } }
        public static string ExePath { get { return Path.Combine(Dir, "ITAssetAgent.exe"); } }
        public static string LogPath { get { return Path.Combine(Dir, "agent.log"); } }

        public static Config Load()
        {
            if (!File.Exists(ConfigPath)) return null;
            string text = File.ReadAllText(ConfigPath);
            Config c = new Config();
            c.Server = Json.ReadString(text, "server");
            c.AgentKey = Json.ReadString(text, "agent_key");
            int interval;
            if (int.TryParse(Json.ReadString(text, "interval_minutes"), out interval) && interval > 0)
                c.IntervalMinutes = interval;
            return (c.Server == null || c.AgentKey == null) ? null : c;
        }

        public void Save()
        {
            Directory.CreateDirectory(Dir);
            JsonWriter w = new JsonWriter();
            w.StartObject();
            w.Prop("server", Server);
            w.Prop("agent_key", AgentKey);
            w.Prop("interval_minutes", IntervalMinutes);
            w.Prop("installed_at", DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));
            w.EndObject();
            File.WriteAllText(ConfigPath, w.ToString(), new UTF8Encoding(false));
            Protect(ConfigPath);
        }

        /*
         * The config holds a bearer credential, so restrict it to SYSTEM and
         * administrators - the accounts the scheduled task actually runs as.
         *
         * Only when elevated: stripping inheritance while running as an
         * ordinary user would lock that user out of the file the agent then
         * has to read on its next run.
         */
        private static void Protect(string path)
        {
            try
            {
                using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
                {
                    if (!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator)) return;
                }
                Run("icacls.exe",
                    "\"" + path + "\" /inheritance:r /grant:r \"*S-1-5-18:(F)\" /grant:r \"*S-1-5-32-544:(F)\"",
                    15000);
            }
            catch { /* the folder ACL under Program Files still applies */ }
        }

        public static string Run(string file, string args, int timeoutMs)
        {
            ProcessStartInfo psi = new ProcessStartInfo(file, args);
            psi.UseShellExecute = false;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.CreateNoWindow = true;
            using (Process p = Process.Start(psi))
            {
                string output = p.StandardOutput.ReadToEnd() + p.StandardError.ReadToEnd();
                p.WaitForExit(timeoutMs);
                return output;
            }
        }
    }

    /* ------------------------------------------------------------ logging -- */

    internal static class Log
    {
        private static readonly object Gate = new object();
        public static bool Echo = true;

        public static void Write(string message)
        {
            string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + message;
            // Progress goes to stderr so that stdout carries only data - it
            // still shows in a console window, but --scan stays pipeable.
            if (Echo) Console.Error.WriteLine(line);
            lock (Gate)
            {
                try
                {
                    Directory.CreateDirectory(Config.InstallDir);
                    // Keep the log from growing without limit on a machine
                    // that reports every few hours for years.
                    FileInfo info = new FileInfo(Config.LogPath);
                    if (info.Exists && info.Length > 1024 * 1024)
                    {
                        string[] all = File.ReadAllLines(Config.LogPath);
                        int keep = Math.Min(200, all.Length);
                        string[] tail = new string[keep];
                        Array.Copy(all, all.Length - keep, tail, 0, keep);
                        File.WriteAllLines(Config.LogPath, tail);
                    }
                    File.AppendAllText(Config.LogPath, line + Environment.NewLine);
                }
                catch { /* logging must never break the run */ }
            }
        }
    }

    /* --------------------------------------------------------- tiny JSON -- */

    internal sealed class JsonWriter
    {
        private readonly StringBuilder sb = new StringBuilder();
        private bool needComma;

        public void StartObject() { Comma(); sb.Append('{'); needComma = false; }
        public void EndObject() { sb.Append('}'); needComma = true; }
        public void StartArray(string name) { Comma(); sb.Append(Quote(name)).Append(":["); needComma = false; }
        public void EndArray() { sb.Append(']'); needComma = true; }
        public void StartObjectProp(string name) { Comma(); sb.Append(Quote(name)).Append(":{"); needComma = false; }

        public void Prop(string name, string value)
        {
            Comma();
            sb.Append(Quote(name)).Append(':').Append(value == null ? "null" : Quote(value));
            needComma = true;
        }

        public void Prop(string name, long? value)
        {
            Comma();
            sb.Append(Quote(name)).Append(':')
              .Append(value.HasValue ? value.Value.ToString(CultureInfo.InvariantCulture) : "null");
            needComma = true;
        }

        public void Prop(string name, bool? value)
        {
            Comma();
            sb.Append(Quote(name)).Append(':')
              .Append(value.HasValue ? (value.Value ? "true" : "false") : "null");
            needComma = true;
        }

        private void Comma() { if (needComma) sb.Append(','); }

        private static string Quote(string s)
        {
            StringBuilder b = new StringBuilder("\"");
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': b.Append("\\\""); break;
                    case '\\': b.Append("\\\\"); break;
                    case '\b': b.Append("\\b"); break;
                    case '\f': b.Append("\\f"); break;
                    case '\n': b.Append("\\n"); break;
                    case '\r': b.Append("\\r"); break;
                    case '\t': b.Append("\\t"); break;
                    default:
                        if (c < ' ') b.Append("\\u").Append(((int)c).ToString("x4"));
                        else b.Append(c);
                        break;
                }
            }
            return b.Append('"').ToString();
        }

        public override string ToString() { return sb.ToString(); }
    }

    /* Just enough JSON reading for the handful of values the server returns. */
    internal static class Json
    {
        public static string ReadString(string json, string key)
        {
            if (json == null) return null;
            string needle = "\"" + key + "\"";
            int at = json.IndexOf(needle, StringComparison.Ordinal);
            if (at < 0) return null;
            at = json.IndexOf(':', at + needle.Length);
            if (at < 0) return null;
            at++;
            while (at < json.Length && char.IsWhiteSpace(json[at])) at++;
            if (at >= json.Length) return null;

            if (json[at] == '"')
            {
                StringBuilder b = new StringBuilder();
                at++;
                while (at < json.Length && json[at] != '"')
                {
                    if (json[at] == '\\' && at + 1 < json.Length) { at++; b.Append(Unescape(json[at])); }
                    else b.Append(json[at]);
                    at++;
                }
                return b.ToString();
            }

            int end = at;
            while (end < json.Length && json[end] != ',' && json[end] != '}' && json[end] != ']') end++;
            string raw = json.Substring(at, end - at).Trim();
            return raw == "null" ? null : raw;
        }

        private static char Unescape(char c)
        {
            switch (c)
            {
                case 'n': return '\n';
                case 'r': return '\r';
                case 't': return '\t';
                default: return c;
            }
        }
    }

    /* -------------------------------------------------------------- WMI --- */

    internal static class Wmi
    {
        public static List<ManagementObject> Query(string wql) { return Query("root\\CIMV2", wql); }

        public static List<ManagementObject> Query(string scope, string wql)
        {
            List<ManagementObject> results = new List<ManagementObject>();
            try
            {
                using (ManagementObjectSearcher searcher =
                    new ManagementObjectSearcher(new ManagementScope(scope), new ObjectQuery(wql)))
                using (ManagementObjectCollection collection = searcher.Get())
                {
                    foreach (ManagementObject item in collection) results.Add(item);
                }
            }
            catch { /* a class missing on this edition of Windows is not an error */ }
            return results;
        }

        public static ManagementObject First(string wql)
        {
            List<ManagementObject> all = Query(wql);
            return all.Count > 0 ? all[0] : null;
        }

        public static string Str(ManagementObject o, string prop)
        {
            if (o == null) return null;
            try
            {
                object v = o[prop];
                if (v == null) return null;
                string s = v.ToString().Trim();
                return s.Length == 0 ? null : s;
            }
            catch { return null; }
        }

        public static long? Num(ManagementObject o, string prop)
        {
            string s = Str(o, prop);
            long n;
            return (s != null && long.TryParse(s, NumberStyles.Any, CultureInfo.InvariantCulture, out n))
                ? (long?)n : null;
        }

        public static bool? Flag(ManagementObject o, string prop)
        {
            if (o == null) return null;
            try
            {
                object v = o[prop];
                return v == null ? (bool?)null : Convert.ToBoolean(v);
            }
            catch { return null; }
        }

        /** WMI datetimes look like 20260828143000.000000+060. */
        public static string Date(ManagementObject o, string prop)
        {
            string raw = Str(o, prop);
            if (raw == null || raw.Length < 14) return null;
            try
            {
                return ManagementDateTimeConverter.ToDateTime(raw).ToString("yyyy-MM-dd HH:mm:ss");
            }
            catch { return null; }
        }

        public static DateTime? DateValue(ManagementObject o, string prop)
        {
            string raw = Str(o, prop);
            if (raw == null || raw.Length < 14) return null;
            try { return ManagementDateTimeConverter.ToDateTime(raw); }
            catch { return null; }
        }
    }

    /* --------------------------------------------------------- inventory -- */

    internal static class Inventory
    {
        private static readonly Dictionary<int, string> ChassisMap = BuildChassisMap();

        private static Dictionary<int, string> BuildChassisMap()
        {
            Dictionary<int, string> m = new Dictionary<int, string>();
            foreach (int i in new[] { 3, 4, 5, 6, 7, 15, 16 }) m[i] = "desktop";
            foreach (int i in new[] { 8, 9, 10, 11, 12, 14, 18, 21, 31 }) m[i] = "laptop";
            foreach (int i in new[] { 17, 23, 28, 29 }) m[i] = "server";
            foreach (int i in new[] { 24, 25, 26 }) m[i] = "workstation";
            m[13] = "all_in_one";
            m[30] = "tablet";
            m[32] = "tablet";
            return m;
        }

        public static string Collect()
        {
            ManagementObject cs = Wmi.First("SELECT * FROM Win32_ComputerSystem");
            ManagementObject os = Wmi.First("SELECT * FROM Win32_OperatingSystem");
            ManagementObject bios = Wmi.First("SELECT * FROM Win32_BIOS");
            ManagementObject encl = Wmi.First("SELECT * FROM Win32_SystemEnclosure");

            List<ManagementObject> cpus = Wmi.Query("SELECT * FROM Win32_Processor");
            List<ManagementObject> mem = Wmi.Query("SELECT * FROM Win32_PhysicalMemory");
            List<ManagementObject> arrays = Wmi.Query("SELECT * FROM Win32_PhysicalMemoryArray");
            List<ManagementObject> disks = Wmi.Query("SELECT * FROM Win32_LogicalDisk WHERE DriveType=3");
            List<ManagementObject> nics = Wmi.Query("SELECT * FROM Win32_NetworkAdapterConfiguration WHERE IPEnabled=true");
            List<ManagementObject> video = Wmi.Query("SELECT * FROM Win32_VideoController");

            JsonWriter w = new JsonWriter();
            w.StartObject();

            string hostName = Environment.MachineName;
            string osCaption = Wmi.Str(os, "Caption");
            w.Prop("host", hostName);
            w.Prop("asset_type", (osCaption != null && osCaption.IndexOf("Server", StringComparison.OrdinalIgnoreCase) >= 0)
                ? "server" : "windows");

            /* ------------------------------------------------------ system */
            long? uptime = null;
            DateTime? boot = Wmi.DateValue(os, "LastBootUpTime");
            if (boot.HasValue) uptime = (long)(DateTime.Now - boot.Value).TotalSeconds;

            string chassis = null;
            if (encl != null)
            {
                try
                {
                    ushort[] types = encl["ChassisTypes"] as ushort[];
                    if (types != null)
                        foreach (ushort t in types)
                            if (ChassisMap.ContainsKey(t)) { chassis = ChassisMap[t]; break; }
                }
                catch { }
            }

            string model = Wmi.Str(cs, "Model");
            string maker = Wmi.Str(cs, "Manufacturer");
            bool isVirtual =
                Matches(model, "Virtual", "VMware", "KVM", "QEMU", "Xen", "Bochs") ||
                Matches(maker, "VMware", "innotek", "QEMU", "Xen");

            string loggedOn = Wmi.Str(cs, "UserName");
            string loggedOnAt = null;
            if (string.IsNullOrEmpty(loggedOn)) LastProfileUser(out loggedOn, out loggedOnAt);

            w.StartObjectProp("system");
            w.Prop("name", hostName);
            w.Prop("domain", Wmi.Str(cs, "Domain"));
            w.Prop("workgroup", Wmi.Str(cs, "Workgroup"));
            w.Prop("manufacturer", maker);
            w.Prop("model", model);
            w.Prop("system_sku", Wmi.Str(cs, "SystemSKUNumber"));
            w.Prop("serial_number", Wmi.Str(bios, "SerialNumber"));
            w.Prop("asset_tag", Wmi.Str(encl, "SMBIOSAssetTag"));
            w.Prop("chassis", chassis);
            w.Prop("memory_bytes", Wmi.Num(cs, "TotalPhysicalMemory"));
            w.Prop("logged_on_user", loggedOn);
            w.Prop("logged_on_at", loggedOnAt);
            w.Prop("uptime_seconds", uptime);
            w.Prop("is_virtual", isVirtual);
            w.EndObject();

            /* ---------------------------------------------------------- os */
            w.StartObjectProp("os");
            w.Prop("caption", osCaption);
            w.Prop("version", Wmi.Str(os, "Version"));
            w.Prop("build", Wmi.Str(os, "BuildNumber"));
            w.Prop("architecture", Wmi.Str(os, "OSArchitecture"));
            w.Prop("install_date", Wmi.Date(os, "InstallDate"));
            w.Prop("service_pack", Wmi.Str(os, "ServicePackMajorVersion"));
            w.EndObject();

            /* -------------------------------------------------------- bios */
            w.StartObjectProp("bios");
            w.Prop("vendor", Wmi.Str(bios, "Manufacturer"));
            w.Prop("version", Wmi.Str(bios, "SMBIOSBIOSVersion"));
            w.Prop("release_date", Wmi.Date(bios, "ReleaseDate"));
            w.EndObject();

            /* --------------------------------------------------------- cpu */
            long cores = 0, logical = 0;
            foreach (ManagementObject c in cpus)
            {
                long? a = Wmi.Num(c, "NumberOfCores"); if (a.HasValue) cores += a.Value;
                long? b = Wmi.Num(c, "NumberOfLogicalProcessors"); if (b.HasValue) logical += b.Value;
            }

            w.StartObjectProp("cpu_summary");
            w.Prop("name", cpus.Count > 0 ? Wmi.Str(cpus[0], "Name") : null);
            w.Prop("count", (long?)cpus.Count);
            w.Prop("cores", cores > 0 ? (long?)cores : null);
            w.Prop("logical", logical > 0 ? (long?)logical : null);
            w.Prop("speed_mhz", cpus.Count > 0 ? Wmi.Num(cpus[0], "MaxClockSpeed") : null);
            w.EndObject();

            w.StartArray("processors");
            foreach (ManagementObject c in cpus)
            {
                w.StartObject();
                w.Prop("name", Wmi.Str(c, "Name"));
                w.Prop("manufacturer", Wmi.Str(c, "Manufacturer"));
                w.Prop("cores", Wmi.Num(c, "NumberOfCores"));
                w.Prop("logical", Wmi.Num(c, "NumberOfLogicalProcessors"));
                w.Prop("speed_mhz", Wmi.Num(c, "MaxClockSpeed"));
                w.Prop("socket", Wmi.Str(c, "SocketDesignation"));
                w.EndObject();
            }
            w.EndArray();

            /* ------------------------------------------------------ memory */
            long slots = 0;
            foreach (ManagementObject a in arrays)
            {
                long? n = Wmi.Num(a, "MemoryDevices");
                if (n.HasValue) slots += n.Value;
            }
            w.Prop("memory_slots_total", slots > 0 ? (long?)slots : null);
            w.Prop("memory_slots_used", (long?)mem.Count);

            w.StartArray("memory");
            foreach (ManagementObject m in mem)
            {
                w.StartObject();
                w.Prop("slot", Wmi.Str(m, "DeviceLocator"));
                w.Prop("capacity_bytes", Wmi.Num(m, "Capacity"));
                w.Prop("speed_mhz", Wmi.Num(m, "Speed"));
                w.Prop("manufacturer", Wmi.Str(m, "Manufacturer"));
                w.Prop("part_number", Wmi.Str(m, "PartNumber"));
                w.Prop("serial_number", Wmi.Str(m, "SerialNumber"));
                w.EndObject();
            }
            w.EndArray();

            /* ------------------------------------------------------- disks */
            long total = 0, free = 0;
            w.StartArray("disks");
            foreach (ManagementObject d in disks)
            {
                long? size = Wmi.Num(d, "Size");
                long? avail = Wmi.Num(d, "FreeSpace");
                if (size.HasValue) total += size.Value;
                if (avail.HasValue) free += avail.Value;

                w.StartObject();
                w.Prop("drive", Wmi.Str(d, "DeviceID"));
                w.Prop("label", Wmi.Str(d, "VolumeName"));
                w.Prop("file_system", Wmi.Str(d, "FileSystem"));
                w.Prop("size_bytes", size);
                w.Prop("free_bytes", avail);
                w.EndObject();
            }
            w.EndArray();
            w.Prop("disk_total_bytes", total > 0 ? (long?)total : null);
            w.Prop("disk_free_bytes", total > 0 ? (long?)free : null);

            /* ----------------------------------------------------- network */
            w.StartArray("network");
            foreach (ManagementObject n in nics)
            {
                w.StartObject();
                w.Prop("name", Wmi.Str(n, "Description"));
                w.Prop("mac_address", Wmi.Str(n, "MACAddress"));
                w.Prop("ip_addresses", JoinArray(n, "IPAddress"));
                w.Prop("subnet", JoinArray(n, "IPSubnet"));
                w.Prop("gateway", JoinArray(n, "DefaultIPGateway"));
                w.Prop("dns_servers", JoinArray(n, "DNSServerSearchOrder"));
                w.Prop("dhcp_enabled", Wmi.Flag(n, "DHCPEnabled"));
                w.Prop("dhcp_server", Wmi.Str(n, "DHCPServer"));
                w.EndObject();
            }
            w.EndArray();

            /* ------------------------------------------------------- video */
            w.StartArray("video");
            foreach (ManagementObject v in video)
            {
                long? h = Wmi.Num(v, "CurrentHorizontalResolution");
                long? y = Wmi.Num(v, "CurrentVerticalResolution");
                w.StartObject();
                w.Prop("name", Wmi.Str(v, "Name"));
                w.Prop("ram_bytes", Wmi.Num(v, "AdapterRAM"));
                w.Prop("driver_version", Wmi.Str(v, "DriverVersion"));
                w.Prop("resolution", (h.HasValue && y.HasValue) ? h.Value + " x " + y.Value : null);
                w.EndObject();
            }
            w.EndArray();

            /* ---------------------------------------------------- software */
            w.StartArray("software");
            int softwareCount = 0;
            foreach (SoftwareEntry app in InstalledSoftware())
            {
                w.StartObject();
                w.Prop("name", app.Name);
                w.Prop("version", app.Version);
                w.Prop("publisher", app.Publisher);
                w.Prop("install_date", app.InstallDate);
                w.Prop("install_location", app.Location);
                w.Prop("size_bytes", app.SizeBytes);
                w.Prop("architecture", app.Architecture);
                w.Prop("package_type", "msi/exe");
                w.Prop("registry_key", app.RegistryKey);
                w.Prop("product_code", app.ProductCode);
                w.Prop("uninstall_string", app.UninstallString);
                w.Prop("quiet_uninstall_string", app.QuietUninstallString);
                w.EndObject();
                softwareCount++;
            }
            w.EndArray();

            /* ----------------------------------------------------- updates */
            w.StartArray("updates");
            foreach (ManagementObject u in Wmi.Query("SELECT * FROM Win32_QuickFixEngineering"))
            {
                w.StartObject();
                w.Prop("hotfix_id", Wmi.Str(u, "HotFixID"));
                w.Prop("description", Wmi.Str(u, "Description"));
                w.Prop("installed_on", Wmi.Str(u, "InstalledOn"));
                w.EndObject();
            }
            w.EndArray();

            /* ----------------------------------------------------- startup */
            w.StartArray("startup");
            foreach (ManagementObject s in Wmi.Query("SELECT * FROM Win32_StartupCommand"))
            {
                w.StartObject();
                w.Prop("name", Wmi.Str(s, "Name"));
                w.Prop("command", Wmi.Str(s, "Command"));
                w.Prop("location", Wmi.Str(s, "Location"));
                w.Prop("run_as", Wmi.Str(s, "User"));
                w.EndObject();
            }
            w.EndArray();

            /* ---------------------------------------------------- printers */
            w.StartArray("printers");
            foreach (ManagementObject p in Wmi.Query("SELECT * FROM Win32_Printer"))
            {
                w.StartObject();
                w.Prop("name", Wmi.Str(p, "Name"));
                w.Prop("driver", Wmi.Str(p, "DriverName"));
                w.Prop("port", Wmi.Str(p, "PortName"));
                w.Prop("is_default", Wmi.Flag(p, "Default"));
                w.Prop("is_network", Wmi.Flag(p, "Network"));
                w.EndObject();
            }
            w.EndArray();

            /* ---------------------------------------------------- security */
            w.StartArray("security");
            AddSecurity(w, "AntiVirusProduct", "antivirus");
            AddSecurity(w, "AntiSpywareProduct", "antispyware");
            AddSecurity(w, "FirewallProduct", "firewall");
            w.EndArray();

            /* --------------------------------------------------- bitlocker */
            w.StartArray("volumes");
            foreach (ManagementObject v in Wmi.Query(
                "root\\CIMV2\\Security\\MicrosoftVolumeEncryption", "SELECT * FROM Win32_EncryptableVolume"))
            {
                long? protection = Wmi.Num(v, "ProtectionStatus");
                long? method = Wmi.Num(v, "EncryptionMethod");
                w.StartObject();
                w.Prop("drive", Wmi.Str(v, "DriveLetter"));
                w.Prop("protection", protection == 1 ? "On" : (protection == 0 ? "Off" : "Unknown"));
                w.Prop("method", EncryptionMethod(method));
                w.EndObject();
            }
            w.EndArray();

            /* ---------------------------------------------------- services */
            w.StartArray("services");
            foreach (ManagementObject s in Wmi.Query("SELECT * FROM Win32_Service"))
            {
                w.StartObject();
                w.Prop("name", Wmi.Str(s, "Name"));
                w.Prop("display_name", Wmi.Str(s, "DisplayName"));
                w.Prop("state", Wmi.Str(s, "State"));
                w.Prop("start_mode", Wmi.Str(s, "StartMode"));
                w.Prop("account", Wmi.Str(s, "StartName"));
                w.EndObject();
            }
            w.EndArray();

            /* ------------------------------------------------------ shares */
            w.StartArray("shares");
            foreach (ManagementObject s in Wmi.Query("SELECT * FROM Win32_Share"))
            {
                w.StartObject();
                w.Prop("name", Wmi.Str(s, "Name"));
                w.Prop("path", Wmi.Str(s, "Path"));
                w.Prop("description", Wmi.Str(s, "Description"));
                w.EndObject();
            }
            w.EndArray();

            /* ------------------------------------------------ local users */
            w.StartArray("local_users");
            foreach (ManagementObject u in Wmi.Query("SELECT * FROM Win32_UserAccount WHERE LocalAccount=true"))
            {
                w.StartObject();
                w.Prop("name", Wmi.Str(u, "Name"));
                w.Prop("full_name", Wmi.Str(u, "FullName"));
                w.Prop("disabled", Wmi.Flag(u, "Disabled"));
                w.EndObject();
            }
            w.EndArray();

            w.EndObject();

            Log.Write("Collected " + softwareCount + " software title(s).");
            return w.ToString();
        }

        private static void AddSecurity(JsonWriter w, string className, string kind)
        {
            foreach (ManagementObject p in Wmi.Query("root\\SecurityCenter2", "SELECT * FROM " + className))
            {
                long? state = Wmi.Num(p, "productState");
                bool? enabled = null, current = null;
                if (state.HasValue)
                {
                    // productState is a bit field: byte 2 is "on", byte 3 is
                    // "definitions current".
                    string hex = state.Value.ToString("x6");
                    string on = hex.Substring(2, 2);
                    enabled = (on == "10" || on == "11");
                    current = hex.Substring(4, 2) == "00";
                }
                w.StartObject();
                w.Prop("product", Wmi.Str(p, "displayName"));
                w.Prop("kind", kind);
                w.Prop("state", state.HasValue ? "0x" + state.Value.ToString("x") : null);
                w.Prop("enabled", enabled);
                w.Prop("up_to_date", current);
                w.EndObject();
            }
        }

        private static string EncryptionMethod(long? method)
        {
            if (!method.HasValue) return null;
            switch (method.Value)
            {
                case 0: return "None";
                case 1: return "AES 128 with Diffuser";
                case 2: return "AES 256 with Diffuser";
                case 3: return "AES 128";
                case 4: return "AES 256";
                case 6: return "Hardware";
                case 7: return "XTS-AES 128";
                case 8: return "XTS-AES 256";
                default: return null;
            }
        }

        private static bool Matches(string value, params string[] needles)
        {
            if (value == null) return false;
            foreach (string n in needles)
                if (value.IndexOf(n, StringComparison.OrdinalIgnoreCase) >= 0) return true;
            return false;
        }

        private static string JoinArray(ManagementObject o, string prop)
        {
            try
            {
                string[] values = o[prop] as string[];
                if (values == null || values.Length == 0) return null;
                return string.Join(", ", values);
            }
            catch { return null; }
        }

        /*
         * Who last used this machine. Win32_ComputerSystem.UserName is null
         * when nobody is at the console, which is exactly the case during a
         * scheduled overnight run - so fall back to the most recently used
         * profile.
         */
        private static void LastProfileUser(out string name, out string when)
        {
            name = null;
            when = null;
            DateTime best = DateTime.MinValue;

            foreach (ManagementObject p in Wmi.Query("SELECT * FROM Win32_UserProfile WHERE Special=false"))
            {
                string sid = Wmi.Str(p, "SID");
                if (sid == null || !sid.StartsWith("S-1-5-21-", StringComparison.Ordinal)) continue;

                DateTime? used = Wmi.DateValue(p, "LastUseTime");
                if (!used.HasValue || used.Value <= best) continue;

                best = used.Value;
                when = used.Value.ToString("yyyy-MM-dd HH:mm:ss");
                try
                {
                    name = new SecurityIdentifier(sid)
                        .Translate(typeof(NTAccount)).ToString();
                }
                catch
                {
                    string path = Wmi.Str(p, "LocalPath");
                    name = path != null ? Path.GetFileName(path) : sid;
                }
            }
        }

        private sealed class SoftwareEntry
        {
            public string Name, Version, Publisher, InstallDate, Location,
                          Architecture, RegistryKey, ProductCode,
                          UninstallString, QuietUninstallString;
            public long? SizeBytes;
        }

        private static IEnumerable<SoftwareEntry> InstalledSoftware()
        {
            List<SoftwareEntry> list = new List<SoftwareEntry>();
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            ReadUninstallKeys(RegistryHive.LocalMachine, RegistryView.Registry64,
                @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall", "x64", list, seen);
            ReadUninstallKeys(RegistryHive.LocalMachine, RegistryView.Registry32,
                @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall", "x86", list, seen);

            return list;
        }

        private static void ReadUninstallKeys(RegistryHive hive, RegistryView view, string path,
                                              string architecture, List<SoftwareEntry> into,
                                              HashSet<string> seen)
        {
            try
            {
                using (RegistryKey root = RegistryKey.OpenBaseKey(hive, view))
                using (RegistryKey uninstall = root.OpenSubKey(path))
                {
                    if (uninstall == null) return;
                    foreach (string keyName in uninstall.GetSubKeyNames())
                    {
                        using (RegistryKey app = uninstall.OpenSubKey(keyName))
                        {
                            if (app == null) continue;

                            string name = app.GetValue("DisplayName") as string;
                            if (string.IsNullOrEmpty(name)) continue;

                            object systemComponent = app.GetValue("SystemComponent");
                            if (systemComponent != null && Convert.ToInt32(systemComponent) == 1) continue;

                            string version = app.GetValue("DisplayVersion") as string;
                            string dedupe = name.Trim() + "|" + (version ?? "");
                            if (!seen.Add(dedupe)) continue;

                            SoftwareEntry entry = new SoftwareEntry();
                            entry.Name = name.Trim();
                            entry.Version = version;
                            entry.Publisher = app.GetValue("Publisher") as string;
                            entry.Location = app.GetValue("InstallLocation") as string;
                            entry.Architecture = architecture;
                            entry.RegistryKey = keyName;
                            entry.UninstallString = app.GetValue("UninstallString") as string;
                            entry.QuietUninstallString = app.GetValue("QuietUninstallString") as string;

                            if (keyName.StartsWith("{", StringComparison.Ordinal) &&
                                keyName.EndsWith("}", StringComparison.Ordinal) && keyName.Length == 38)
                            {
                                entry.ProductCode = keyName;
                            }

                            string installDate = app.GetValue("InstallDate") as string;
                            if (installDate != null && installDate.Length == 8)
                            {
                                entry.InstallDate = installDate.Substring(0, 4) + "-" +
                                                    installDate.Substring(4, 2) + "-" +
                                                    installDate.Substring(6, 2);
                            }

                            object size = app.GetValue("EstimatedSize");
                            if (size != null)
                            {
                                try { entry.SizeBytes = Convert.ToInt64(size) * 1024; } catch { }
                            }

                            into.Add(entry);
                        }
                    }
                }
            }
            catch { /* an unreadable hive is not worth failing the whole scan */ }
        }
    }

    /* ------------------------------------------------------------- portal -- */

    internal static class Portal
    {
        public static string Post(string url, string body, string agentKey, out HttpStatusCode status)
        {
            status = 0;
            // Modern portals are on TLS 1.2; .NET 4.0 defaults lower.
            try { ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072; } catch { }

            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
            request.Method = "POST";
            request.ContentType = "application/json";
            request.Timeout = 180000;
            request.ReadWriteTimeout = 180000;
            request.UserAgent = "ITAssetAgent/" + Build.Version;
            if (agentKey != null) request.Headers.Add("X-Agent-Key", agentKey);

            byte[] payload = Encoding.UTF8.GetBytes(body);
            request.ContentLength = payload.Length;
            using (Stream s = request.GetRequestStream()) s.Write(payload, 0, payload.Length);

            try
            {
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                {
                    status = response.StatusCode;
                    using (StreamReader reader = new StreamReader(response.GetResponseStream()))
                        return reader.ReadToEnd();
                }
            }
            catch (WebException ex)
            {
                HttpWebResponse response = ex.Response as HttpWebResponse;
                if (response == null) throw;
                status = response.StatusCode;
                using (StreamReader reader = new StreamReader(response.GetResponseStream()))
                    return reader.ReadToEnd();
            }
        }
    }

    /* ------------------------------------------------------------ program -- */

    public static class Program
    {
        private const string TaskName = "IT Asset Portal Agent";

        public static int Main(string[] rawArgs)
        {
            List<string> args = new List<string>(rawArgs);
            bool silent = Has(args, "--silent") || Has(args, "/silent") || Has(args, "/quiet");
            Log.Echo = !silent;

            string server = Value(args, "--server") ?? Build.Server;
            string token = Value(args, "--token") ?? Build.Token;

            try
            {
                if (Has(args, "--uninstall") || Has(args, "/uninstall")) return Uninstall();
                if (Has(args, "--status")) return Status();
                if (Has(args, "--scan")) { Console.WriteLine(Inventory.Collect()); return 0; }
                if (Has(args, "--run")) return Report();

                return Install(server, token, silent);
            }
            catch (Exception ex)
            {
                Log.Write("FAILED: " + ex.Message);
                if (!silent) Pause("Installation failed: " + ex.Message);
                return 1;
            }
        }

        /* ------------------------------------------------------- install -- */

        private static int Install(string server, string token, bool silent)
        {
            // Elevation buys two things: writing under Program Files, and a
            // scheduled task running as SYSTEM. A custom install location
            // needs neither, so do not demand it there.
            bool needsElevation = string.IsNullOrEmpty(
                Environment.GetEnvironmentVariable("ITASSETAGENT_HOME"));

            if (needsElevation && !IsAdministrator())
            {
                string message = "This installer needs to run as an administrator.\r\n\r\n" +
                                 "Right-click it and choose \"Run as administrator\".";
                Log.Write(message);
                if (!silent) Pause(message);
                return 5;
            }

            if (string.IsNullOrEmpty(server) || server.StartsWith("@@", StringComparison.Ordinal))
            {
                string message = "No portal address was built into this installer.\r\n" +
                                 "Run it with:  ITAssetAgent.exe --server http://portal:3000 --token <token>";
                Log.Write(message);
                if (!silent) Pause(message);
                return 2;
            }
            server = server.TrimEnd('/');

            Log.Write("Installing the IT Asset Portal agent");
            Log.Write("  portal: " + server);

            // Enrol before installing anything, so a wrong token or an
            // unreachable portal fails without leaving files behind.
            Log.Write("Enrolling...");
            JsonWriter enrol = new JsonWriter();
            enrol.StartObject();
            enrol.Prop("token", token);
            enrol.Prop("hostname", Environment.MachineName);
            enrol.Prop("os", Wmi.Str(Wmi.First("SELECT * FROM Win32_OperatingSystem"), "Caption"));
            enrol.Prop("version", Build.Version);
            enrol.EndObject();

            HttpStatusCode status;
            string response;
            try
            {
                response = Portal.Post(server + "/api/agent/enrol", enrol.ToString(), null, out status);
            }
            catch (Exception ex)
            {
                string message = "Could not reach the portal at " + server + ".\r\n\r\n" + ex.Message;
                Log.Write(message);
                if (!silent) Pause(message);
                return 3;
            }

            string agentKey = Json.ReadString(response, "agent_key");
            if (agentKey == null)
            {
                string reason = Json.ReadString(response, "error") ?? response;
                string message = "Enrolment was refused: " + reason;
                Log.Write(message);
                if (!silent) Pause(message);
                return 4;
            }
            Log.Write("Enrolled successfully.");

            Config config = new Config();
            config.Server = server;
            config.AgentKey = agentKey;
            int interval;
            if (int.TryParse(Json.ReadString(response, "interval_minutes"), out interval) && interval > 0)
                config.IntervalMinutes = interval;

            // Copy ourselves into Program Files, unless we are already there.
            Directory.CreateDirectory(Config.InstallDir);
            string source = Process.GetCurrentProcess().MainModule.FileName;
            if (!string.Equals(source, Config.ExePath, StringComparison.OrdinalIgnoreCase))
            {
                File.Copy(source, Config.ExePath, true);
                Log.Write("Installed to " + Config.ExePath);
            }

            config.Save();

            if (IsAdministrator())
            {
                CreateTask(config.IntervalMinutes);
                Log.Write("Scheduled task created - reporting every " + config.IntervalMinutes + " minutes.");
            }
            else
            {
                Log.Write("Not elevated - no scheduled task was created. "
                        + "The agent will only report when run by hand.");
            }

            Log.Write("Running the first scan...");
            int result = Report();

            if (result == 0)
            {
                string message = "The agent is installed and this machine has reported in.\r\n\r\n" +
                                 "It will report every " + config.IntervalMinutes + " minutes, and at every startup.";
                Log.Write("Done.");
                if (!silent) Pause(message, "Installed");
            }
            else if (!silent)
            {
                Pause("The agent installed, but the first report failed.\r\n\r\n" +
                      "See " + Config.LogPath + " for the reason. It will try again on schedule.");
            }
            return result;
        }

        private static void CreateTask(int intervalMinutes)
        {
            // schtasks rather than the Task Scheduler COM API: fewer moving
            // parts, and identical behaviour across Windows versions.
            Config.Run("schtasks.exe", "/Delete /TN \"" + TaskName + "\" /F", 20000);

            string command = "\"" + Config.ExePath + "\" --run --silent";

            // At startup, so a laptop that was off overnight reports as soon
            // as it is back rather than waiting for the next slot.
            string atStartup = "/Create /TN \"" + TaskName + "\" /TR " + Quote(command) +
                               " /SC ONSTART /RU SYSTEM /RL HIGHEST /F";
            Config.Run("schtasks.exe", atStartup, 30000);

            // And on the interval. schtasks caps /MO for MINUTE at 1439.
            int minutes = Math.Max(5, Math.Min(intervalMinutes, 1439));
            string repeating = "/Create /TN \"" + TaskName + " (interval)\" /TR " + Quote(command) +
                               " /SC MINUTE /MO " + minutes + " /RU SYSTEM /RL HIGHEST /F";
            Config.Run("schtasks.exe", repeating, 30000);
        }

        private static string Quote(string s) { return "\"\\\"" + s.Replace("\"", "") + "\\\"\""; }

        /* -------------------------------------------------------- report -- */

        private static int Report()
        {
            Config config = Config.Load();
            if (config == null)
            {
                Log.Write("Not enrolled - no config.json. Run the installer first.");
                return 2;
            }

            string inventory = Inventory.Collect();

            StringBuilder body = new StringBuilder();
            body.Append("{\"version\":\"").Append(Build.Version).Append("\",\"inventory\":")
                .Append(inventory).Append('}');

            Log.Write("Reporting to " + config.Server + " (" + (body.Length / 1024) + " KB)...");

            HttpStatusCode status;
            string response;
            try
            {
                response = Portal.Post(config.Server + "/api/agent/checkin", body.ToString(),
                                       config.AgentKey, out status);
            }
            catch (Exception ex)
            {
                Log.Write("Check-in failed: " + ex.Message);
                return 1;
            }

            if (status != HttpStatusCode.OK)
            {
                Log.Write("Check-in refused (" + (int)status + "): " +
                          (Json.ReadString(response, "error") ?? response));
                return 1;
            }

            Log.Write("Check-in accepted (asset id " + Json.ReadString(response, "asset_id") + ").");

            // The portal owns the schedule; adopt a changed interval.
            int interval;
            if (int.TryParse(Json.ReadString(response, "interval_minutes"), out interval)
                && interval > 0 && interval != config.IntervalMinutes)
            {
                Log.Write("Portal changed the interval to " + interval + " minutes.");
                config.IntervalMinutes = interval;
                config.Save();
                CreateTask(interval);
            }
            return 0;
        }

        /* ------------------------------------------------------ uninstall -- */

        private static int Uninstall()
        {
            bool needsElevation = string.IsNullOrEmpty(
                Environment.GetEnvironmentVariable("ITASSETAGENT_HOME"));

            if (needsElevation && !IsAdministrator())
            {
                Pause("Removing the agent needs administrator rights.");
                return 5;
            }

            Log.Write("Removing the agent...");
            Config.Run("schtasks.exe", "/Delete /TN \"" + TaskName + "\" /F", 20000);
            Config.Run("schtasks.exe", "/Delete /TN \"" + TaskName + " (interval)\" /F", 20000);

            try { if (File.Exists(Config.ConfigPath)) File.Delete(Config.ConfigPath); } catch { }

            /*
             * We cannot delete our own running executable, so leave a one-shot
             * command to remove the folder once this process has exited.
             */
            string self = Process.GetCurrentProcess().MainModule.FileName;
            if (self.StartsWith(Config.InstallDir, StringComparison.OrdinalIgnoreCase))
            {
                Process.Start(new ProcessStartInfo("cmd.exe",
                    "/c timeout /t 3 /nobreak >nul & rmdir /s /q \"" + Config.InstallDir + "\"")
                { CreateNoWindow = true, UseShellExecute = false });
                Console.WriteLine("Agent removed. The install folder is deleted in a moment.");
            }
            else
            {
                try { Directory.Delete(Config.InstallDir, true); } catch { }
                Console.WriteLine("Agent removed.");
            }
            return 0;
        }

        private static int Status()
        {
            Config config = Config.Load();
            Console.WriteLine("IT Asset Portal agent " + Build.Version);
            Console.WriteLine("  installed at : " + Config.InstallDir);
            if (config == null)
            {
                Console.WriteLine("  enrolled     : no");
                return 1;
            }
            Console.WriteLine("  enrolled     : yes");
            Console.WriteLine("  portal       : " + config.Server);
            Console.WriteLine("  interval     : every " + config.IntervalMinutes + " minutes");
            Console.WriteLine("  log          : " + Config.LogPath);
            return 0;
        }

        /* --------------------------------------------------------- helpers -- */

        private static bool IsAdministrator()
        {
            try
            {
                using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
                    return new WindowsPrincipal(identity)
                        .IsInRole(WindowsBuiltInRole.Administrator);
            }
            catch { return false; }
        }

        private static bool Has(List<string> args, string flag)
        {
            return args.FindIndex(a => string.Equals(a, flag, StringComparison.OrdinalIgnoreCase)) >= 0;
        }

        private static string Value(List<string> args, string flag)
        {
            int at = args.FindIndex(a => string.Equals(a, flag, StringComparison.OrdinalIgnoreCase));
            return (at >= 0 && at + 1 < args.Count) ? args[at + 1] : null;
        }

        /** A dialog when double-clicked, a printed line when scripted. */
        private static void Pause(string message, string title = "IT Asset Portal agent")
        {
            Console.WriteLine();
            Console.WriteLine(message);
            try
            {
                System.Reflection.Assembly forms = System.Reflection.Assembly.Load(
                    "System.Windows.Forms, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089");
                Type box = forms.GetType("System.Windows.Forms.MessageBox");
                box.GetMethod("Show", new[] { typeof(string), typeof(string) })
                   .Invoke(null, new object[] { message, title });
            }
            catch
            {
                Console.WriteLine();
                Console.WriteLine("Press any key to close...");
                try { Console.ReadKey(true); } catch { }
            }
        }
    }
}
