// v3.6.3 QA 工具：为真实 llama.exe（router 模式）及其所有子进程施加「硬上限工作集」，
// 用于可重复地复现内存不足时 llama.cpp 的 VirtualLock 失败回退（warning: failed to VirtualLock …）。
// 由 test-e2e-v363-mlock-fallback.js 使用：隔离 settings.json 的 llamaExe 指向本包装器，
// 真实 llama.exe 路径由环境变量 LLAMA_JOBWRAP_REAL 传入（main.js 启动时继承环境变量）。
//   LLAMA_JOBWRAP_MAXWS_MB 工作集硬上限（MB，默认 4096；模型宿主权重（约 16GB+）远大于该值，使 VirtualLock 必然失败）
// 其余参数原样透传给真实 llama.exe，继承 stdout/stderr，退出码透传。
// 说明：JOB_OBJECT_LIMIT_WORKINGSET 需要 SeIncreaseQuotaPrivilege（普通用户令牌没有），因此改为
//       Job Object（仅 KILL_ON_JOB_CLOSE 回收进程树）+ 轮询进程树，对每个新出现的后代进程调用
//       SetProcessWorkingSetSizeEx(QUOTA_LIMITS_HARDWS_MAX_ENABLE)，使进程自身也无法把最大工作集抬到上限以上。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

static class JobWrap
{
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32W
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    const int JobObjectExtendedLimitInformation = 9;
    const uint CREATE_SUSPENDED = 0x00000004;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const int STARTF_USESTDHANDLES = 0x00000100;
    const uint INFINITE = 0xFFFFFFFF;
    const uint TH32CS_SNAPPROCESS = 0x00000002;
    const uint PROCESS_SET_QUOTA = 0x0100;
    const uint QUOTA_LIMITS_HARDWS_MAX_ENABLE = 0x00000004;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbInfo);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetProcessWorkingSetSizeEx(IntPtr hProcess, UIntPtr dwMinimumWorkingSetSize, UIntPtr dwMaximumWorkingSetSize, uint Flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    static string Quote(string a)
    {
        if (a.Length == 0) return "\"\"";
        if (a.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return a;
        return "\"" + a.Replace("\"", "\\\"") + "\"";
    }

    static HashSet<uint> DescendantsOf(uint rootPid, Dictionary<uint, uint> parentOf)
    {
        HashSet<uint> set = new HashSet<uint>();
        set.Add(rootPid);
        bool changed = true;
        while (changed)
        {
            changed = false;
            foreach (KeyValuePair<uint, uint> kv in parentOf)
            {
                if (!set.Contains(kv.Key) && set.Contains(kv.Value))
                {
                    set.Add(kv.Key);
                    changed = true;
                }
            }
        }
        return set;
    }

    static int Main(string[] args)
    {
        string real = Environment.GetEnvironmentVariable("LLAMA_JOBWRAP_REAL");
        if (String.IsNullOrEmpty(real) || !System.IO.File.Exists(real))
        {
            Console.Error.WriteLine("jobwrap: LLAMA_JOBWRAP_REAL missing or not found: " + (real ?? ""));
            return 90;
        }
        int maxWsMb = 4096;
        string mb = Environment.GetEnvironmentVariable("LLAMA_JOBWRAP_MAXWS_MB");
        if (!String.IsNullOrEmpty(mb))
        {
            int parsed;
            if (int.TryParse(mb, out parsed) && parsed > 0) maxWsMb = parsed;
        }
        ulong maxWsBytes = (ulong)maxWsMb * 1024UL * 1024UL;

        string cmd = Quote(real);
        foreach (string a in args) cmd += " " + Quote(a);

        IntPtr hJob = CreateJobObject(IntPtr.Zero, null);
        if (hJob == IntPtr.Zero)
        {
            Console.Error.WriteLine("jobwrap: CreateJobObject failed: " + Marshal.GetLastWin32Error());
            return 91;
        }
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        ext.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        int sz = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr pExt = Marshal.AllocHGlobal(sz);
        try
        {
            Marshal.StructureToPtr(ext, pExt, false);
            if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, pExt, (uint)sz))
            {
                Console.Error.WriteLine("jobwrap: SetInformationJobObject failed: " + Marshal.GetLastWin32Error());
                return 92;
            }
        }
        finally
        {
            Marshal.FreeHGlobal(pExt);
        }

        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = GetStdHandle(-10);
        si.hStdOutput = GetStdHandle(-11);
        si.hStdError = GetStdHandle(-12);
        PROCESS_INFORMATION pi;
        bool ok = CreateProcessW(real, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT, IntPtr.Zero, System.IO.Path.GetDirectoryName(real), ref si, out pi);
        if (!ok)
        {
            Console.Error.WriteLine("jobwrap: CreateProcessW failed: " + Marshal.GetLastWin32Error() + " cmd=" + cmd);
            return 93;
        }
        if (!AssignProcessToJobObject(hJob, pi.hProcess))
        {
            Console.Error.WriteLine("jobwrap: AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error());
        }
        bool wsOk = SetProcessWorkingSetSizeEx(pi.hProcess, (UIntPtr)(1024UL * 1024UL), (UIntPtr)maxWsBytes, QUOTA_LIMITS_HARDWS_MAX_ENABLE);
        Console.Error.WriteLine("jobwrap: hard-ws root pid=" + pi.dwProcessId + " max=" + maxWsMb + "MB ok=" + wsOk + (wsOk ? "" : " err=" + Marshal.GetLastWin32Error()));
        ResumeThread(pi.hThread);

        // 监控进程树：router 模式会在 /models/load 时为模型派生 worker 子进程，新进程出现后立即施加同样的硬上限
        uint rootPid = (uint)pi.dwProcessId;
        bool exitFlag = false;
        Thread monitor = new Thread(delegate()
        {
            HashSet<uint> applied = new HashSet<uint>();
            applied.Add(rootPid);
            while (!exitFlag)
            {
                try
                {
                    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
                    if (snap != IntPtr.Zero && snap != new IntPtr(-1))
                    {
                        Dictionary<uint, uint> parentOf = new Dictionary<uint, uint>();
                        Dictionary<uint, string> nameOf = new Dictionary<uint, string>();
                        PROCESSENTRY32W pe = new PROCESSENTRY32W();
                        pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
                        if (Process32FirstW(snap, ref pe))
                        {
                            do
                            {
                                parentOf[pe.th32ProcessID] = pe.th32ParentProcessID;
                                nameOf[pe.th32ProcessID] = pe.szExeFile;
                            } while (Process32NextW(snap, ref pe));
                        }
                        CloseHandle(snap);
                        HashSet<uint> tree = DescendantsOf(rootPid, parentOf);
                        foreach (uint pid in tree)
                        {
                            if (applied.Contains(pid)) continue;
                            IntPtr hp = OpenProcess(PROCESS_SET_QUOTA, false, pid);
                            if (hp == IntPtr.Zero) continue; // 进程可能已退出或暂不可打开，下个周期重试
                            bool w = SetProcessWorkingSetSizeEx(hp, (UIntPtr)(1024UL * 1024UL), (UIntPtr)maxWsBytes, QUOTA_LIMITS_HARDWS_MAX_ENABLE);
                            int err = w ? 0 : Marshal.GetLastWin32Error();
                            CloseHandle(hp);
                            applied.Add(pid);
                            string nm = nameOf.ContainsKey(pid) ? nameOf[pid] : "?";
                            Console.Error.WriteLine("jobwrap: hard-ws pid=" + pid + " name=" + nm + " max=" + maxWsMb + "MB ok=" + w + (w ? "" : " err=" + err));
                        }
                    }
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("jobwrap: monitor error " + ex.Message);
                }
                Thread.Sleep(120);
            }
        });
        monitor.IsBackground = true;
        monitor.Start();

        WaitForSingleObject(pi.hProcess, INFINITE);
        exitFlag = true;
        uint code = 0;
        GetExitCodeProcess(pi.hProcess, out code);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        CloseHandle(hJob);
        return unchecked((int)code);
    }
}