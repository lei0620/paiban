using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

internal static class PaibanLauncher
{
    private sealed class Installation
    {
        public int version { get; set; }
        public string id { get; set; }
        public int port { get; set; }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length != 1) return 2;
            string executable = Path.GetFullPath(typeof(PaibanLauncher).Assembly.Location);
            string root = InstallationRoot(executable);
            string configuration = Path.Combine(root, "paiban-launch.json");
            if (new FileInfo(configuration).Length > 4096) return 2;
            var install = new JavaScriptSerializer().Deserialize<Installation>(File.ReadAllText(configuration));
            if (install.version != 1 || !Regex.IsMatch(install.id ?? "", @"\A[a-f0-9]{32}\z") ||
                install.port < 1024 || install.port > 65535) return 2;

            if (args[0] == "--startup")
            {
                var start = new ProcessStartInfo(Path.Combine(root, @"runtime\powershell\pwsh.exe"))
                {
                    Arguments = "-NoProfile -NonInteractive -File " +
                        Quote(Path.Combine(root, @"program\scripts\installed-launch.ps1")) +
                        " -DataRoot " + Quote(Path.Combine(root, "userdata")),
                    WorkingDirectory = root,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                using (var panel = Process.Start(start)) return panel == null ? 1 : 0;
            }
            if (args[0] != "--status" && args[0] != "--enable" && args[0] != "--disable") return 2;
            var folder = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
            return UpdateShortcut(root, executable, folder, install.id, args[0]);
        }
        catch (Exception)
        {
            return 1;
        }
    }

    private static string Quote(string value)
    {
        return "\"" + value + "\"";
    }

    private static string InstallationRoot(string executable)
    {
        var assets = new FileInfo(executable).Directory;
        var program = assets.Parent;
        if (string.Compare(assets.Name, "assets", StringComparison.OrdinalIgnoreCase) != 0 ||
            string.Compare(program.Name, "program", StringComparison.OrdinalIgnoreCase) != 0)
            throw new InvalidOperationException();
        var root = program.Parent;
        if (root.Parent != null && root.Parent.Name == "versions" &&
            Regex.IsMatch(root.Name, @"\Av\d+\.\d+\.\d+\z")) root = root.Parent.Parent;
        else if (root.Parent != null && root.Parent.Name == "local-builds" &&
            Regex.IsMatch(root.Name, @"\Adev-[a-f0-9-]{36}\z")) root = root.Parent.Parent;
        if (root == null || !Regex.IsMatch(root.FullName, @"\A[a-df-z]:\\", RegexOptions.IgnoreCase))
            throw new InvalidOperationException();
        return root.FullName;
    }

    internal static int UpdateShortcut(string root, string executable, string folder, string id, string action)
    {
        if (!Directory.Exists(folder)) return 1;
        string shortcut = Path.Combine(folder, "派板-" + id + ".lnk");
        bool exists = File.Exists(shortcut);
        if (!exists && action != "--enable") return 3;
        if (exists && (File.GetAttributes(shortcut) & FileAttributes.ReparsePoint) != 0) return 1;
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell", true));
        dynamic link = null;
        try
        {
            link = shell.CreateShortcut(shortcut);
            if (exists)
            {
                string target = link.TargetPath;
                if (link.Arguments != "--startup" ||
                    !string.Equals(root, InstallationRoot(target), StringComparison.OrdinalIgnoreCase) ||
                    !string.Equals(Path.GetFileName(target), "Paiban.exe", StringComparison.OrdinalIgnoreCase))
                    return 1;
                if (action != "--disable") return 0;
                File.Delete(shortcut);
                return File.Exists(shortcut) ? 1 : 3;
            }

            link.TargetPath = executable;
            link.WorkingDirectory = root;
            link.Arguments = "--startup";
            link.Description = "登录 Windows 后启动派板";
            link.IconLocation = executable + ",0";
            link.Save();
            return File.Exists(shortcut) ? 0 : 1;
        }
        finally
        {
            if (link != null) Marshal.FinalReleaseComObject(link);
            Marshal.FinalReleaseComObject(shell);
        }
    }
}
