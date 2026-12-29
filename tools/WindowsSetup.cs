// Build with the .NET Framework C# compiler. The payload is the same portable ZIP.
using System;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Windows.Forms;
[assembly: AssemblyTitle("ToChat 安装程序")]
[assembly: AssemblyProduct("ToChat")]
internal static class WindowsSetup {
    static void Extract(string path) {
        using (Stream input = Assembly.GetExecutingAssembly().GetManifestResourceStream("ToChat.zip"))
        using (var zip = new ZipArchive(input, ZipArchiveMode.Read)) zip.ExtractToDirectory(path);
    }
    [STAThread]
    static int Main(string[] args) {
        bool extract = args.Length == 2 && args[0] == "--extract";
        try {
            if (extract) {
                if (Directory.Exists(args[1])) return 2;
                Extract(args[1]);
                return 0;
            }
            string parent = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "ToChat");
            string version = Assembly.GetExecutingAssembly().GetName().Version.ToString(3);
            string target = Path.Combine(parent, "app-" + version);
            string shortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs),"ToChat.lnk");
            string info = "安装 ToChat " + version + " 到当前用户目录并创建开始菜单快捷方式？\n\n" + target +
                "\n\n此安装使用独立的数据目录，不导入其他便携版或开发环境的身份和聊天记录。";
            if (MessageBox.Show(info, "ToChat", MessageBoxButtons.OKCancel, MessageBoxIcon.Information)!=DialogResult.OK)return 0;
            if(Directory.Exists(target))throw new IOException("此版本已安装，请使用开始菜单中的 ToChat。");
            Directory.CreateDirectory(parent);
            string stage=Path.Combine(parent,"install-"+Guid.NewGuid().ToString("N"));
            Extract(stage);
            Directory.Move(stage,target);
            dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic link=shell.CreateShortcut(shortcut);
            link.TargetPath=Path.Combine(target,"Start-ToChat.cmd");
            link.WorkingDirectory=target;
            link.Description="ToChat "+version;
            link.Save();
            MessageBox.Show("安装完成。请从开始菜单启动 ToChat。\n已有服务使用 8788 端口时，请先关闭旧服务。", "ToChat");
            return 0;
        } catch(Exception error) {
            if(!extract) MessageBox.Show(error.Message,"ToChat 安装失败",MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
