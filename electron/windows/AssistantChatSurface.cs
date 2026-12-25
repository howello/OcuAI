// Some Weixin builds expose only Qt panes, with no UIA edit control or native caret.
// Only the foreground Weixin main window with its own MMUI render surface is eligible.
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

internal static partial class AssistantChatPaste
{
    [StructLayout(LayoutKind.Sequential)]
    internal struct Position {
        public int x, y;
        public Position(int x, int y) { this.x = x; this.y = y; }
        public bool Same(Position other) { return x == other.x && y == other.y; }
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Bounds { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct CursorInfo { public int size, flags; public IntPtr handle; public Position point; }
    [StructLayout(LayoutKind.Sequential)]
    struct ThreadInfo {
        public uint size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public Bounds rect;
    }

    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out Bounds rect);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref Position point);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr hwnd, EnumProc callback, IntPtr state);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flag);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref ThreadInfo info);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Position point);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Position point);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo cursor);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr LoadCursor(IntPtr instance, IntPtr id);

    static string WindowClass(IntPtr hwnd) {
        var cls = new StringBuilder(128);
        GetClassName(hwnd, cls, cls.Capacity);
        return cls.ToString();
    }

    internal struct SurfaceChild {
        public readonly ControlType Kind;
        public readonly bool Offscreen;
        public SurfaceChild(ControlType kind, bool offscreen = false) { Kind = kind; Offscreen = offscreen; }
    }

    internal static bool IsPaneLayout(params SurfaceChild[] children) {
        int panes = 0;
        foreach (var child in children) {
            // Windows may expose a hidden title bar alongside the two Qt panes after activation.
            // Ignore only this decoration. Never discard an edit control or a popup as "hidden".
            if (child.Kind == ControlType.TitleBar && child.Offscreen) continue;
            if (child.Kind != ControlType.Pane || ++panes > 4) return false;
        }
        return panes > 0;
    }

    static Result CheckChatSurface(IntPtr window, AutomationElement root, uint pid) {
        if (root == null || !root.Current.ClassName.StartsWith("Qt", StringComparison.Ordinal)) return Result.EditorMissing;
        var children = root.FindAll(TreeScope.Children, Condition.TrueCondition);
        var layout = new SurfaceChild[children.Count];
        for (int i = 0; i < children.Count; ++i) {
            var child = children[i].Current;
            layout[i] = new SurfaceChild(child.ControlType, child.IsOffscreen);
        }
        if (!IsPaneLayout(layout)) return Result.Layout;
        bool render = false;
        EnumChildWindows(window, (h, state) => {
            render = Owner(h) == pid && IsWindowVisible(h) &&
                WindowClass(h).StartsWith("MMUIRenderSubWindow", StringComparison.Ordinal);
            return !render;
        }, IntPtr.Zero);
        return render ? Result.Ok : Result.RenderMissing;
    }

    static bool BelongsToSurface(IntPtr hwnd, IntPtr window, uint pid) {
        if (hwnd == IntPtr.Zero || GetAncestor(hwnd, 2) != window || Owner(hwnd) != pid) return false;
        string cls = WindowClass(hwnd);
        return cls.StartsWith("Qt", StringComparison.Ordinal) || cls.StartsWith("MMUIRenderSubWindow", StringComparison.Ordinal);
    }

    static IntPtr SurfaceFocus(IntPtr window, uint pid) {
        if (GetForegroundWindow() != window || IsIconic(window) || !IsWindowVisible(window)) return IntPtr.Zero;
        uint owner;
        var thread = GetWindowThreadProcessId(window, out owner);
        var info = new ThreadInfo { size = (uint)Marshal.SizeOf(typeof(ThreadInfo)) };
        if (owner != pid || !GetGUIThreadInfo(thread, ref info) || info.active != window ||
            info.capture != IntPtr.Zero || info.menu != IntPtr.Zero || info.move != IntPtr.Zero ||
            !BelongsToSurface(info.focus, window, pid)) return IntPtr.Zero;
        return info.focus;
    }

    // Coordinates only guide hit testing. Two separated points must both report a text cursor.
    // Only the left point is eligible for a single click, away from the lower-right send button.
    internal static Result LocateTextRow(Position origin, int width, int height, double scale,
        Func<Position, Result> hover, Func<Position, Result> click) {
        if (scale <= 0 || width < 480 * scale || height < 360 * scale) return Result.TooSmall;
        int y = origin.y + height - (int)Math.Round(85 * scale);
        var right = new Position(origin.x + width * 74 / 100, y);
        var left = new Position(origin.x + width * 62 / 100, y);
        Result first = hover(right);
        if (first == Result.Covered) {
            // A floating window may cover the right-hand sample.
            first = hover(new Position(origin.x + width * 52 / 100, y));
        }
        if (first != Result.Ok) return first;
        Result second = hover(left);
        return second == Result.Ok ? click(left) : second;
    }

    static bool At(Position point) {
        Position current;
        return GetCursorPos(out current) && point.Same(current);
    }

    static bool TextCursor(Position point, IntPtr beam) {
        var cursor = new CursorInfo { size = Marshal.SizeOf(typeof(CursorInfo)) };
        return GetCursorInfo(ref cursor) && cursor.flags == 1 && cursor.handle == beam && cursor.point.Same(point);
    }

    static Result FocusSurface(IntPtr window, uint pid, uint sequence, out IntPtr focused) {
        focused = IntPtr.Zero;
        var originalFocus = SurfaceFocus(window, pid);
        if (originalFocus == IntPtr.Zero) return Result.Focus;
        var beam = LoadCursor(IntPtr.Zero, new IntPtr(32513)); // IDC_IBEAM
        var origin = new Position();
        Position saved;
        Bounds bounds;
        if (beam == IntPtr.Zero || !GetCursorPos(out saved) || !GetClientRect(window, out bounds) ||
            !ClientToScreen(window, ref origin)) return Result.PositionUnavailable;
        var last = saved;
        Func<Position, Result> check = point => {
            if (!At(last)) return Result.Moved;
            if (KeysHeld()) return Result.KeysHeld;
            if (GetClipboardSequenceNumber() != sequence) return Result.Changed;
            if (SurfaceFocus(window, pid) != originalFocus) return Result.Focus;
            return BelongsToSurface(WindowFromPoint(point), window, pid) ? Result.Ok : Result.Covered;
        };
        Func<Position, Result> hover = point => {
            Result status = check(point);
            if (status != Result.Ok) return status;
            if (!SetCursorPos(point.x, point.y)) return Result.Moved;
            last = point;
            Thread.Sleep(95);
            status = check(point);
            if (status != Result.Ok) return status;
            return TextCursor(point, beam) ? Result.Ok : Result.NoTextCursor;
        };
        Func<Position, Result> click = point => {
            if (!Permit("FOCUS", "CLICK")) return Result.Stopped;
            Result status = check(point);
            if (status != Result.Ok) return status;
            if (!TextCursor(point, beam)) return Result.NoTextCursor;
            var buttons = new[] { new Input(0x02u), new Input(0x04u) }; // left down and up, no motion
            if (SendInput(2, buttons, Marshal.SizeOf(typeof(Input))) != 2) return Result.InputRejected;
            Thread.Sleep(55);
            if (!At(point)) return Result.Moved;
            return BelongsToSurface(WindowFromPoint(point), window, pid) ? Result.Ok : Result.Covered;
        };
        Result result;
        try {
            result = LocateTextRow(origin, bounds.right, bounds.bottom, GetDpiForWindow(window) / 96.0, hover, click);
        } finally {
            // If the user has taken the pointer back, do not move it again.
            if (!last.Same(saved) && At(last) && (GetAsyncKeyState(1) & 0x8000) == 0 &&
                (GetAsyncKeyState(2) & 0x8000) == 0) SetCursorPos(saved.x, saved.y);
        }
        if (result != Result.Ok) return result;
        focused = SurfaceFocus(window, pid);
        return focused != IntPtr.Zero ? Result.Ok : Result.Focus;
    }
}
