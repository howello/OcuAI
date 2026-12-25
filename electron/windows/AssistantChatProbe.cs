// One read-only UI Automation query. No hooks, focus changes, screenshots or input.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows;
using System.Windows.Automation;

internal static class AssistantChatProbe
{
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);

    static uint Owner(IntPtr hwnd) {
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        return pid;
    }

    static string Label(string name) {
        if (String.IsNullOrWhiteSpace(name)) return "";
        string text = name.Split('\r', '\n')[0].Trim();
        if (text.Length > 100 || text == "微信" || text == "WeChat" || text == "Weixin") return "";
        return text;
    }

    internal static IEnumerable<string> ReadLabels(AutomationElement root, double scale, bool headerOnly = false) {
        Rect window = root.Current.BoundingRectangle;
        if (window.IsEmpty || window.Width < 240 * scale) yield break;
        var traversal = TreeWalker.ControlViewWalker;
        var queue = new Queue<AutomationElement>();
        queue.Enqueue(root);
        int remaining = 220;
        while (queue.Count != 0 && remaining > 0) {
            AutomationElement parent = queue.Dequeue();
            for (var item = traversal.GetFirstChild(parent); item != null && --remaining > 0;
                 item = traversal.GetNextSibling(item)) {
                var info = item.Current;
                Rect box = info.BoundingRectangle;
                if (info.IsOffscreen || box.IsEmpty || !box.IntersectsWith(window)) continue;
                var type = info.ControlType;
                if (type == ControlType.ListItem || type == ControlType.TreeItem) {
                    if (!headerOnly && box.Left < window.Left + window.Width * 0.45 &&
                        true.Equals(item.GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty, true))) {
                        var selected = Label(info.Name);
                        if (selected.Length != 0) yield return selected;
                    }
                    continue;
                }
                // Only inspect the header and selection state of the conversation list.
                // Do not walk message rows, edit boxes or the document containing the chat.
                if (type == ControlType.Edit || type == ControlType.Document || type == ControlType.Button ||
                    type == ControlType.Menu || type == ControlType.MenuItem) continue;
                double y = (box.Top - window.Top) / scale;
                bool nearTop = y >= 0 && y < 82;
                if (nearTop && (type == ControlType.Text || type == ControlType.TitleBar ||
                    info.AutomationId.IndexOf("ChatTitle", StringComparison.OrdinalIgnoreCase) >= 0)) {
                    if (headerOnly && (box.Left < window.Left + 200 * scale || box.Right > window.Right - 55 * scale)) continue;
                    if (box.Height <= 70 * scale && (box.Left > window.Left + 180 * scale || window.Width < 615 * scale)) {
                        var title = Label(info.Name);
                        if (title.Length != 0) yield return title;
                    }
                }
                if (type == ControlType.Text || type == ControlType.TitleBar) continue;
                if (type == ControlType.List && box.Left > window.Left + 180 * scale) continue;
                if (nearTop || box.Left < window.Left + 180 * scale) queue.Enqueue(item);
            }
        }
    }

    [MTAThread]
    static void Main(string[] args) {
        try {
            uint appId;
            if (args.Length != 1 || !UInt32.TryParse(args[0], out appId)) return;
            IntPtr hwnd = GetForegroundWindow();
            if (hwnd == IntPtr.Zero) return;
            // If a click just activated the assistant, only consider the next app in Z order.
            if (Owner(hwnd) == appId) {
                for (int n = 0; n < 32; n++) {
                    hwnd = GetWindow(hwnd, 2); // GW_HWNDNEXT
                    if (hwnd == IntPtr.Zero) return;
                    if (IsWindowVisible(hwnd) && !IsIconic(hwnd) && Owner(hwnd) != appId) break;
                }
            }
            if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return;
            using (var process = Process.GetProcessById((int)Owner(hwnd))) {
                if (!String.Equals(process.ProcessName, "Weixin", StringComparison.OrdinalIgnoreCase)
                    && !String.Equals(process.ProcessName, "WeChat", StringComparison.OrdinalIgnoreCase)) return;
            }
            var root = AutomationElement.FromHandle(hwnd);
            double scale = Math.Max(1.0, GetDpiForWindow(hwnd) / 96.0);
            Console.OutputEncoding = new UTF8Encoding(false);
            string caption = Label(root.Current.Name);
            if (caption.Length != 0) Console.WriteLine(caption);
            foreach (string title in ReadLabels(root, scale)) Console.WriteLine(title);
        } catch (Exception) {
            // Missing UIA support or a closed window means no reliable selection.
        }
    }
}
