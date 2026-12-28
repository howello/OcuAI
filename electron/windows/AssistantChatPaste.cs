// Windows only. One explicit candidate click, one verified chat editor, no send action.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;

internal static partial class AssistantChatPaste
{
    // Only return a stage code. Never include window titles, chat contents or clipboard text.
    internal enum Result {
        Ok = 0, Stopped = 1, Changed = 2, Window = 10, Foreground = 11, EditorMissing = 12,
        Focus = 13, KeysHeld = 14, InputRejected = 15, Covered = 16, Moved = 17, NoTextCursor = 18,
        OtherControls = 19, Layout = 20, RenderMissing = 21, TooSmall = 22, PositionUnavailable = 23,
        Unconfirmed = 24, SearchResult = 25, SearchUnavailable = 26
    }
    delegate bool EnumProc(IntPtr hwnd, IntPtr state);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr state);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] input, int size);

    static uint Owner(IntPtr hwnd) {
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        return pid;
    }

    static IntPtr MainWindow() {
        var ids = new HashSet<uint>();
        foreach (string name in new[] { "Weixin", "WeChat" }) {
            foreach (var process in Process.GetProcessesByName(name)) {
                using (process) ids.Add((uint)process.Id);
            }
        }
        if (ids.Count == 0) return IntPtr.Zero;
        var windows = new List<IntPtr>();
        EnumWindows((hwnd, state) => {
            if (!ids.Contains(Owner(hwnd)) || GetWindow(hwnd, 4) != IntPtr.Zero) return true; // GW_OWNER
            // 微信可能同时存在隐藏的多开主窗口，只把可见窗口视为当前主窗口。
            if (!IsWindowVisible(hwnd)) return true;
            var text = new StringBuilder(128);
            GetClassName(hwnd, text, text.Capacity);
            string cls = text.ToString();
            GetWindowText(hwnd, text, text.Capacity);
            string caption = text.ToString();
            if (cls == "WeChatMainWndForPC" || cls == "mmui::MainWindow" ||
                (cls.StartsWith("Qt", StringComparison.Ordinal) &&
                (caption == "微信" || caption == "Weixin" || caption == "WeChat"))) windows.Add(hwnd);
            return true;
        }, IntPtr.Zero);
        return windows.Count == 1 ? windows[0] : IntPtr.Zero;
    }

    static bool Activate(IntPtr window) {
        if (IsIconic(window)) ShowWindowAsync(window, 9); // SW_RESTORE
        else if (!IsWindowVisible(window)) ShowWindowAsync(window, 5); // SW_SHOW
        for (int i = 0; i < 20 && (IsIconic(window) || !IsWindowVisible(window)); ++i) Thread.Sleep(20);
        if (IsIconic(window) || !IsWindowVisible(window)) return false;
        if (GetForegroundWindow() != window) SetForegroundWindow(window);
        for (int i = 0; i < 15 && GetForegroundWindow() != window; ++i) Thread.Sleep(20);
        return GetForegroundWindow() == window;
    }

    internal static bool Composer(string id, string cls, Rect window, Rect box) {
        if (window.IsEmpty || box.IsEmpty || !window.IntersectsWith(box) ||
            box.Top < window.Top + window.Height * 0.4 || box.Width < window.Width * 0.2) return false;
        if ((id + cls).IndexOf("search", StringComparison.OrdinalIgnoreCase) >= 0) return false;
        return id == "chat_input_field" || id == "ChatInputField" || cls == "mmui::ChatInputField" ||
            cls == "ChatInputField" || cls == "RichEditComponent";
    }

    static bool Usable(AutomationElement item, Rect bounds, uint pid) {
        var info = item.Current;
        return info.ProcessId == pid && info.IsEnabled && !info.IsOffscreen && !info.IsPassword &&
            info.IsKeyboardFocusable && Composer(info.AutomationId, info.ClassName, bounds, info.BoundingRectangle);
    }

    static AutomationElement Editor(AutomationElement root, uint pid, out bool noControls) {
        noControls = false;
        var bounds = root.Current.BoundingRectangle;
        // A restored chat usually already has the caret. Avoid traversing long message lists.
        var focused = AutomationElement.FocusedElement;
        if (focused != null && Usable(focused, bounds, pid)) {
            var ancestor = focused;
            for (int i = 0; i < 24 && ancestor != null; ++i) {
                if (Automation.Compare(root, ancestor)) return focused;
                ancestor = TreeWalker.RawViewWalker.GetParent(ancestor);
            }
        }
        var controls = root.FindAll(TreeScope.Descendants, new OrCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document),
            new PropertyCondition(AutomationElement.AutomationIdProperty, "chat_input_field"),
            new PropertyCondition(AutomationElement.ClassNameProperty, "mmui::ChatInputField")));
        noControls = controls.Count == 0;
        AutomationElement candidate = null;
        foreach (AutomationElement item in controls) {
            if (!Usable(item, bounds, pid)) continue;
            if (candidate != null) return null;
            candidate = item;
        }
        return candidate;
    }

    static bool Focused(IntPtr window, AutomationElement input) {
        if (GetForegroundWindow() != window) return false;
        var focused = AutomationElement.FocusedElement;
        return focused != null && Automation.Compare(input, focused);
    }

    // The native INPUT union must have room for MOUSEINPUT on both x86 and x64.
    [StructLayout(LayoutKind.Sequential)]
    struct Mouse { public int x, y; public uint data, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)]
    struct Keyboard { public ushort key, scan; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Explicit)]
    struct Payload { [FieldOffset(0)] public Keyboard keyboard; [FieldOffset(0)] public Mouse mouse; }
    [StructLayout(LayoutKind.Sequential)]
    internal struct Input { uint type; Payload payload;
        public Input(ushort key, uint flags) {
            type = 1;
            payload = new Payload { keyboard = new Keyboard { key = key, flags = flags } };
        }
        public Input(uint mouseFlags) {
            type = 0;
            payload = new Payload { mouse = new Mouse { flags = mouseFlags } };
        }
        internal static Input Character(char value, bool up) {
            var key = new Input(0, up ? 6u : 4u);
            key.payload.keyboard.scan = value;
            return key;
        }
        internal ushort Key { get { return payload.keyboard.key; } }
        internal uint Flags { get { return payload.keyboard.flags; } }
    }

    internal static Input[] AppendAndPaste() {
        const ushort ctrl = 0x11, end = 0x23, v = 0x56;
        const uint extended = 1, up = 2;
        // Ctrl+End collapses an existing selection at the end of the draft. No select-all or Enter.
        return new[] { new Input(ctrl, 0), new Input(end, extended), new Input(end, extended | up),
                       new Input(v, 0), new Input(v, up), new Input(ctrl, up) };
    }

    internal static Input[] ReplaceAndPaste() {
        return new[] { new Input(0x11, 0), new Input(0x41, 0), new Input(0x41, 2),
                       new Input(0x56, 0), new Input(0x56, 2), new Input(0x11, 2) };
    }

    static bool NeedsNewline(AutomationElement input) {
        object pattern;
        if (input != null && input.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) {
            var first = ((TextPattern)pattern).DocumentRange.GetText(1);
            return !String.IsNullOrEmpty(first);
        }
        // Without a readable text range retain the entire draft and separate the candidate.
        return true;
    }

    static bool KeysHeld() {
        foreach (int key in new[] { 0x01, 0x02, 0x04, 0x10, 0x11, 0x12, 0x5B, 0x5C })
            if ((GetAsyncKeyState(key) & 0x8000) != 0) return true;
        return false;
    }

    internal static bool Permit(string step, string expected) {
        Console.WriteLine(step);
        Console.Out.Flush();
        return Console.ReadLine() == expected;
    }

    static Result Run() {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected) return Result.Stopped;
        SetThreadDpiAwarenessContext(new IntPtr(-4)); // per-monitor DPI, physical screen coordinates
        uint sequence = GetClipboardSequenceNumber();
        var command = (Console.ReadLine() ?? "").Split(' ');
        if (command.Length != 4 || command[0] != "TARGET") return Result.Stopped;
        bool locate = command[1] == "1", append = command[2] == "1";
        string target = Encoding.UTF8.GetString(Convert.FromBase64String(command[3]));
        if (target.Length > 100 || !Matches(target, target, false)) return Result.Unconfirmed;
        IntPtr main = MainWindow();
        if (sequence == 0 || main == IntPtr.Zero) return Result.Window;
        uint pid = Owner(main);
        IntPtr window = ChooseWindow(main, pid, target, locate);
        if (window == IntPtr.Zero) return Result.Unconfirmed;
        if (pid == 0 || !Activate(window)) return Result.Foreground;
        if (!Header(window, main, pid, target)) {
            if (!locate || window != main) return Result.Unconfirmed;
            var status = Search(main, pid, target, sequence);
            if (status != Result.Ok) return status;
            Thread.Sleep(300);
            if (!Header(window, main, pid, target)) return Result.Unconfirmed;
        }
        AutomationElement root = null, input = null;
        bool noControls = false;
        // Restoring from the tray can briefly expose an empty Qt window.
        for (int i = 0; i < 3; ++i) {
            if (GetForegroundWindow() != window || Owner(window) != pid) return Result.Foreground;
            try {
                root = AutomationElement.FromHandle(window);
                input = Editor(root, pid, out noControls);
                if (input != null || !noControls) break;
            } catch (ElementNotAvailableException) { noControls = false; }
            if (i < 2) Thread.Sleep(85);
        }
        if (GetForegroundWindow() != window || Owner(window) != pid) return Result.Foreground;
        if (KeysHeld()) return Result.KeysHeld;
        if (GetClipboardSequenceNumber() != sequence) return Result.Changed;
        IntPtr canvasFocus = IntPtr.Zero;
        if (input != null) {
            if (!Focused(window, input)) input.SetFocus();
            for (int i = 0; i < 12 && !Focused(window, input); ++i) Thread.Sleep(20);
            if (!Focused(window, input)) return Result.Focus;
        } else {
            // Never fall through to mouse input on a conflicting or ambiguous UIA match.
            if (!noControls) return Result.OtherControls;
            var surface = CheckChatSurface(window, root, pid);
            if (surface != Result.Ok) return surface;
            if (!Permit("HOVER", "CHECK")) return Result.Stopped;
            var result = FocusSurface(window, pid, sequence, out canvasFocus);
            if (result != Result.Ok) return result;
        }
        if (!Header(window, main, pid, target)) return Result.Unconfirmed;
        if (append && NeedsNewline(input)) {
            if (GetClipboardSequenceNumber() != sequence || !Permit("PREFIX", "UPDATED")) return Result.Changed;
            sequence = GetClipboardSequenceNumber();
            if (sequence == 0) return Result.Changed;
        }
        if (!Permit("READY", "PASTE")) return Result.Stopped;
        if (input != null) {
            if (!Usable(input, root.Current.BoundingRectangle, pid) || !Focused(window, input)) return Result.Focus;
        } else if (canvasFocus == IntPtr.Zero || SurfaceFocus(window, pid) != canvasFocus) return Result.Focus;
        if (KeysHeld()) return Result.KeysHeld;
        var keys = append ? AppendAndPaste() : ReplaceAndPaste();
        if (GetClipboardSequenceNumber() != sequence) return Result.Changed;
        if (Owner(window) != pid || GetForegroundWindow() != window) return Result.Foreground;
        return SendInput((uint)keys.Length, keys, Marshal.SizeOf(typeof(Input))) == keys.Length ? Result.Ok : Result.InputRejected;
    }

    [MTAThread]
    static int Main() {
        try { return (int)Run(); }
        catch (Exception) { return (int)Result.Stopped; }
    }
}
