// 投手 Chrome 桥的原生消息主机（.NET Framework 4，编译成几 KB 的 host.exe）。
// Chrome/Firefox 用 4 字节小端长度前缀的 JSON 走 stdin/stdout；本程序只做字节转发，
// 连到投手主进程的命名管道 \\.\pipe\toushou-chrome-bridge。两端帧格式相同，
// 因此主机不需要解析任何 JSON（除了对端认证）。
//
// 对端认证：连接管道后先发一个随机 nonce（auth_challenge），应用必须用运行期
// 令牌做 HMAC-SHA256 回应（auth_response）；主机验证通过才开始转发。冒充的
// 本地进程拿不到令牌就过不了这一关（同用户且能读令牌文件的恶意程序除外，
// 那需要代码签名级别的隔离）。
//
// 注意：客户端必须用 PipeOptions.Asynchronous + ReadAsync。同步管道句柄上
// 挂起的阻塞 Read 会挡住主线程的 Write（实测会卡死在扩展回复回写这一步）。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

internal static class Program
{
    private const string PipeName = "toushou-chrome-bridge";
    private const int MaxFrame = 64 * 1024 * 1024;
    private static readonly Object WriteLock = new Object();
    private static readonly Object PendingLock = new Object();
    private static readonly Queue<byte[]> Pending = new Queue<byte[]>();
    private static int _pendingBytes;
    private const int MaxPendingFrames = 64;
    private const int MaxPendingBytes = 1024 * 1024;
    private static Stream _pipe;

    private static void Main()
    {
        var relay = new Thread(PipeLoop) { IsBackground = true };
        relay.Start();

        var stdin = Console.OpenStandardInput();
        var header = new byte[4];
        try
        {
            while (ReadFull(stdin, header, 4))
            {
                var length = BitConverter.ToInt32(header, 0);
                if (length < 0 || length > MaxFrame) break;
                var body = new byte[length];
                if (!ReadFull(stdin, body, length)) break;
                var pipe = _pipe;
                if (pipe == null)
                {
                    var frame = new byte[4 + length];
                    Buffer.BlockCopy(header, 0, frame, 0, 4);
                    Buffer.BlockCopy(body, 0, frame, 4, length);
                    lock (PendingLock)
                    {
                        if (Pending.Count < MaxPendingFrames && _pendingBytes + frame.Length <= MaxPendingBytes)
                        {
                            Pending.Enqueue(frame);
                            _pendingBytes += frame.Length;
                        }
                    }
                    continue;
                }
                try
                {
                    lock (WriteLock)
                    {
                        WriteAsync(pipe, header, 0, 4).GetAwaiter().GetResult();
                        WriteAsync(pipe, body, 0, length).GetAwaiter().GetResult();
                    }
                }
                catch { _pipe = null; }
            }
        }
        catch { }
        Environment.Exit(0);
    }

    private static string ReadToken()
    {
        try
        {
            var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "toushou", "chrome-bridge", "bridge-token");
            if (!File.Exists(path)) return null;
            var token = File.ReadAllText(path).Trim();
            return token.Length >= 32 ? token : null;
        }
        catch { return null; }
    }

    private static string HmacHex(string token, string role, string hostNonce, string appNonce, string process)
    {
        using (var hmac = new System.Security.Cryptography.HMACSHA256(Encoding.UTF8.GetBytes(token)))
        {
            var payload = string.Join("\n", new[] { "toushou.chrome-bridge.v2", role, hostNonce, appNonce, process });
            var hash = hmac.ComputeHash(Encoding.UTF8.GetBytes(payload));
            var builder = new StringBuilder(hash.Length * 2);
            foreach (var value in hash) builder.Append(value.ToString("x2"));
            return builder.ToString();
        }
    }

    private static byte[] Framed(string json)
    {
        var payload = Encoding.UTF8.GetBytes(json);
        var frame = new byte[4 + payload.Length];
        BitConverter.GetBytes(payload.Length).CopyTo(frame, 0);
        payload.CopyTo(frame, 4);
        return frame;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessBasicInformation
    {
        public IntPtr Reserved1;
        public IntPtr PebBaseAddress;
        public IntPtr Reserved2a;
        public IntPtr Reserved2b;
        public IntPtr UniqueProcessId;
        public IntPtr InheritedFromUniqueProcessId;
    }

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr processHandle, int processInformationClass,
        ref ProcessBasicInformation processInformation, int processInformationLength, out int returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(int desiredAccess, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private static int ParentProcessIdOf(int processId)
    {
        var handle = OpenProcess(0x1000, false, processId); // PROCESS_QUERY_LIMITED_INFORMATION
        if (handle == IntPtr.Zero) return 0;
        try
        {
            var info = new ProcessBasicInformation();
            int length;
            var status = NtQueryInformationProcess(handle, 0, ref info,
                Marshal.SizeOf(typeof(ProcessBasicInformation)), out length);
            return status == 0 ? info.InheritedFromUniqueProcessId.ToInt32() : 0;
        }
        catch { return 0; }
        finally { CloseHandle(handle); }
    }

    /// <summary>会拉起原生主机的浏览器进程名（chrome / msedge / brave / opera / vivaldi / firefox）。</summary>
    private static readonly HashSet<string> BrowserProcessNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "chrome", "msedge", "brave", "opera", "vivaldi", "firefox"
    };

    /// <summary>
    /// Chromium 在 Windows 上通过 cmd.exe 启动原生主机（browser → cmd → host），
    /// 所以只取直接父进程会拿到 cmd；需要沿进程树向上找浏览器进程。
    /// </summary>
    private static string ParentProcessName()
    {
        try
        {
            var pid = Process.GetCurrentProcess().Id;
            for (var depth = 0; depth < 4; depth++)
            {
                pid = ParentProcessIdOf(pid);
                if (pid <= 0) return null;
                using (var parent = Process.GetProcessById(pid))
                {
                    var name = parent.ProcessName;
                    if (!string.IsNullOrEmpty(name) && BrowserProcessNames.Contains(name)) return name.ToLowerInvariant();
                }
            }
            return null;
        }
        catch { return null; }
    }

    private static string ExtractMac(string json)
    {
        var match = Regex.Match(json ?? "", "\"mac\"\\s*:\\s*\"([0-9a-fA-F]{64})\"");
        return match.Success ? match.Groups[1].Value.ToLowerInvariant() : null;
    }

    private static string ExtractNonce(string json)
    {
        var match = Regex.Match(json ?? "", "\"nonce\"\\s*:\\s*\"([0-9a-fA-F]{16,128})\"");
        return match.Success ? match.Groups[1].Value : null;
    }

    private static bool ReadFrameWithTimeout(Stream stream, int timeoutMs, out string text)
    {
        string result = null;
        var task = Task.Run(() =>
        {
            var header = new byte[4];
            if (!ReadFull(stream, header, 4)) return null;
            var length = BitConverter.ToInt32(header, 0);
            if (length < 0 || length > MaxFrame) return null;
            var body = new byte[length];
            if (!ReadFull(stream, body, length)) return null;
            return Encoding.UTF8.GetString(body);
        });
        if (!task.Wait(timeoutMs)) { text = null; return false; }
        result = task.Result;
        text = result;
        return result != null;
    }

    private static void PipeLoop()
    {
        var stdout = Console.OpenStandardOutput();
        while (true)
        {
            NamedPipeClientStream pipe = null;
            try
            {
                pipe = new NamedPipeClientStream(".", PipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
                pipe.Connect(1000);
                var token = ReadToken();
                if (token == null) { pipe.Dispose(); Thread.Sleep(1500); continue; }
                var nonce = Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N");
                var processName = (ParentProcessName() ?? "").ToLowerInvariant();
                if (!Regex.IsMatch(processName, "^[a-z0-9 -]{0,64}$")) processName = "";
                var processField = string.IsNullOrEmpty(processName) ? "" : ",\"process\":\"" + processName + "\"";
                var challenge = Framed("{\"id\":0,\"method\":\"auth_challenge\",\"params\":{\"nonce\":\"" + nonce + "\"" + processField + "}}");
                WriteAsync(pipe, challenge, 0, challenge.Length).GetAwaiter().GetResult();
                string response;
                if (!ReadFrameWithTimeout(pipe, 3000, out response)) { pipe.Dispose(); Thread.Sleep(1500); continue; }
                var mac = ExtractMac(response);
                var appNonce = ExtractNonce(response);
                if (mac == null || appNonce == null || !Regex.IsMatch(appNonce, "^[0-9a-f]{64}$") ||
                    !string.Equals(mac, HmacHex(token, "app", nonce, appNonce, processName), StringComparison.OrdinalIgnoreCase))
                {
                    pipe.Dispose();
                    Thread.Sleep(1500);
                    continue;
                }
                // 双向认证：应用也发一个 nonce，主机用令牌回 HMAC，证明自己也能读到令牌文件。
                var confirm = Framed("{\"id\":0,\"method\":\"auth_confirm\",\"params\":{\"mac\":\"" + HmacHex(token, "host", nonce, appNonce, processName) + "\"}}");
                WriteAsync(pipe, confirm, 0, confirm.Length).GetAwaiter().GetResult();
                _pipe = pipe;
                byte[][] pending;
                lock (PendingLock)
                {
                    pending = Pending.ToArray();
                    Pending.Clear();
                    _pendingBytes = 0;
                }
                if (pending.Length > 0)
                {
                    lock (WriteLock)
                    {
                        foreach (var frame in pending)
                        {
                            try { WriteAsync(pipe, frame, 0, frame.Length).GetAwaiter().GetResult(); }
                            catch { break; }
                        }
                    }
                }
                var header = new byte[4];
                while (true)
                {
                    if (!ReadFullAsync(pipe, header, 4).GetAwaiter().GetResult()) break;
                    var length = BitConverter.ToInt32(header, 0);
                    if (length < 0 || length > MaxFrame) break;
                    var body = new byte[length];
                    if (!ReadFullAsync(pipe, body, length).GetAwaiter().GetResult()) break;
                    lock (WriteLock)
                    {
                        stdout.Write(header, 0, 4);
                        stdout.Write(body, 0, length);
                        stdout.Flush();
                    }
                }
            }
            catch { }
            finally
            {
                _pipe = null;
                if (pipe != null) { try { pipe.Dispose(); } catch { } }
            }
            Thread.Sleep(1500);
        }
    }

    private static bool ReadFull(Stream stream, byte[] buffer, int count)
    {
        var offset = 0;
        while (offset < count)
        {
            int read;
            try { read = stream.Read(buffer, offset, count - offset); }
            catch { return false; }
            if (read <= 0) return false;
            offset += read;
        }
        return true;
    }

    private static async Task<bool> ReadFullAsync(Stream stream, byte[] buffer, int count)
    {
        var offset = 0;
        while (offset < count)
        {
            int read;
            try { read = await stream.ReadAsync(buffer, offset, count - offset).ConfigureAwait(false); }
            catch { return false; }
            if (read <= 0) return false;
            offset += read;
        }
        return true;
    }

    private static async Task WriteAsync(Stream stream, byte[] buffer, int offset, int count)
    {
        await stream.WriteAsync(buffer, offset, count).ConfigureAwait(false);
    }
}
