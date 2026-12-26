// v3.6.3 QA 工具：锁定大量物理内存（VirtualLock），制造「可锁定内存不足」条件，
// 用于真实复现 llama.cpp mmap+mlock 在内存不足时 VirtualLock 失败并回退普通 mmap 的行为。
// 用法：memhold.exe <lockMB> [holdSeconds]
//   输出 "MEMHOLD locked=True bytes=<n> err=0" 表示已锁定；收到 stdin 一行（或 holdSeconds 到期）后解锁退出。
//   输出 "MEMHOLD released" 后进程退出。
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

static class MemHold
{
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr VirtualAlloc(IntPtr lpAddress, UIntPtr dwSize, uint flAllocationType, uint flProtect);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool VirtualFree(IntPtr lpAddress, UIntPtr dwSize, uint dwFreeType);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool VirtualLock(IntPtr lpAddress, UIntPtr dwSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool VirtualUnlock(IntPtr lpAddress, UIntPtr dwSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessWorkingSetSize(IntPtr hProcess, out UIntPtr lpMinimumWorkingSetSize, out UIntPtr lpMaximumWorkingSetSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetProcessWorkingSetSize(IntPtr hProcess, UIntPtr dwMinimumWorkingSetSize, UIntPtr dwMaximumWorkingSetSize);

    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    static int Main(string[] args)
    {
        int mb = 16384;
        if (args.Length > 0)
        {
            int p;
            if (int.TryParse(args[0], out p) && p > 0) mb = p;
        }
        int holdSec = 300;
        if (args.Length > 1)
        {
            int p;
            if (int.TryParse(args[1], out p) && p > 0) holdSec = p;
        }
        ulong bytes = (ulong)mb * 1024UL * 1024UL;
        IntPtr ptr = VirtualAlloc(IntPtr.Zero, (UIntPtr)bytes, 0x3000, 0x04); // MEM_COMMIT|MEM_RESERVE, PAGE_READWRITE
        if (ptr == IntPtr.Zero)
        {
            Console.WriteLine("MEMHOLD alloc=False err=" + Marshal.GetLastWin32Error());
            return 1;
        }
        // 逐页写入，确保真正占用物理内存
        unsafe
        {
            byte* p = (byte*)ptr.ToPointer();
            for (ulong off = 0; off < bytes; off += 4096)
            {
                p[off] = 1;
            }
        }
        UIntPtr minWs, maxWs;
        if (!GetProcessWorkingSetSize(GetCurrentProcess(), out minWs, out maxWs))
        {
            Console.WriteLine("MEMHOLD getws=False err=" + Marshal.GetLastWin32Error());
            return 2;
        }
        ulong newMin = minWs.ToUInt64() + bytes + 16UL * 1024UL * 1024UL;
        ulong newMax = Math.Max(maxWs.ToUInt64(), newMin) + 64UL * 1024UL * 1024UL;
        bool sws = SetProcessWorkingSetSize(GetCurrentProcess(), (UIntPtr)newMin, (UIntPtr)newMax);
        if (!sws)
        {
            Console.WriteLine("MEMHOLD setws=False err=" + Marshal.GetLastWin32Error());
            return 3;
        }
        bool locked = VirtualLock(ptr, (UIntPtr)bytes);
        int err = locked ? 0 : Marshal.GetLastWin32Error();
        Console.WriteLine("MEMHOLD locked=" + locked + " bytes=" + bytes + " mb=" + mb + " err=" + err);
        Console.Out.Flush();
        if (!locked)
        {
            return 4;
        }
        // 等待 stdin 一行（父进程释放信号）或超时
        Thread reader = new Thread(delegate()
        {
            try { Console.In.ReadLine(); } catch { }
            lock (typeof(MemHold)) { Monitor.PulseAll(typeof(MemHold)); }
        });
        reader.IsBackground = true;
        reader.Start();
        lock (typeof(MemHold))
        {
            Monitor.Wait(typeof(MemHold), holdSec * 1000);
        }
        bool unlocked = VirtualUnlock(ptr, (UIntPtr)bytes);
        VirtualFree(ptr, UIntPtr.Zero, 0x8000); // MEM_RELEASE
        Console.WriteLine("MEMHOLD released unlocked=" + unlocked);
        Console.Out.Flush();
        return 0;
    }
}