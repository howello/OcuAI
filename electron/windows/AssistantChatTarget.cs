using System;
using System.Collections.Generic;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;

internal static partial class AssistantChatPaste
{
    static string Caption(IntPtr hwnd) {
        var buffer = new StringBuilder(256);
        GetWindowText(hwnd, buffer, buffer.Capacity);
        return buffer.ToString();
    }

    internal static bool Matches(string text, string target, bool ocr) {
        if (String.IsNullOrWhiteSpace(text) || String.IsNullOrWhiteSpace(target)) return false;
        text = text.Trim().Normalize(NormalizationForm.FormKC);
        target = target.Trim().Normalize(NormalizationForm.FormKC);
        // Chinese OCR separates individual ideographs with spaces. Never allow substring matches.
        if (ocr) text = Regex.Replace(text, @"(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])", "");
        if (Regex.IsMatch(text, @"\(\s*\d+\s*人?\s*\)$") || text.Contains("…") || text.EndsWith("...")) return false;
        return String.Equals(text, target, StringComparison.OrdinalIgnoreCase);
    }

    static bool Independent(IntPtr hwnd, uint pid, string target) {
        if (Owner(hwnd) != pid || !IsWindowVisible(hwnd) || !Matches(Caption(hwnd), target, false)) return false;
        var cls = WindowClass(hwnd);
        return cls == "ChatWnd" || cls == "mmui::ChatWindow" || cls.StartsWith("Qt", StringComparison.Ordinal);
    }

    static bool Header(IntPtr window, IntPtr main, uint pid, string target) {
        if (GetForegroundWindow() != window || Owner(window) != pid) return false;
        if (window != main) return Independent(window, pid, target);
        double scale = Math.Max(1, GetDpiForWindow(window) / 96.0);
        var root = AutomationElement.FromHandle(window);
        bool match = false;
        foreach (var label in AssistantChatProbe.ReadLabels(root, scale, true)) {
            if (!Matches(label, target, false)) return false;
            match = true;
        }
        if (match) return true;
        Bounds b;
        if (!GetClientRect(window, out b) || b.right < scale * 480) return false;
        int left = (int)(228 * scale), top = (int)(7 * scale);
        var lines = ReadRegion(window, pid, left, top, Math.Min((int)(530 * scale),
            b.right - left - (int)(90 * scale)), (int)(60 * scale));
        return lines.Count == 1 && lines[0].X > left + (int)(9 * scale) && Matches(lines[0].Text, target, true);
    }

    static IntPtr ChooseWindow(IntPtr main, uint pid, string target, bool locate) {
        var foreground = GetForegroundWindow();
        if (foreground == main && Header(main, main, pid, target)) return main;
        if (foreground != main && Independent(foreground, pid, target)) return foreground;
        var detached = new List<IntPtr>();
        var first = IntPtr.Zero;
        EnumWindows((h, s) => {
            if (Owner(h) != pid || !IsWindowVisible(h)) return true;
            if (first == IntPtr.Zero && !IsIconic(h)) first = h;
            if (h != main && Independent(h, pid, target)) detached.Add(h);
            return true;
        }, IntPtr.Zero);
        if (!locate) return first == main || detached.Contains(first) ? first : IntPtr.Zero;
        return detached.Count == 1 ? detached[0] : detached.Count > 1 ? IntPtr.Zero : main;
    }

    static bool SearchAllowed(IntPtr window, uint pid, uint sequence) {
        return GetForegroundWindow() == window && Owner(window) == pid && IsWindowVisible(window) &&
            GetClipboardSequenceNumber() == sequence && !KeysHeld();
    }

    // Only an explicitly identified, empty search field may receive a search term.
    static Result Search(IntPtr main, uint pid, string target, uint sequence) {
        if (!SearchAllowed(main, pid, sequence) || !Permit("SEARCH", "LOOKUP")) return Result.Stopped;
        var root = AutomationElement.FromHandle(main);
        var area = root.Current.BoundingRectangle;
        var scale = Math.Max(1, GetDpiForWindow(main) / 96.0);
        var fields = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
        AutomationElement field = null;
        foreach (AutomationElement control in fields) {
            var info = control.Current;
            var rect = info.BoundingRectangle;
            var label = info.AutomationId + " " + info.ClassName + " " + info.Name;
            if (info.ProcessId != pid || info.IsPassword || info.IsOffscreen || !info.IsEnabled ||
                rect.IsEmpty || rect.Top > area.Top + 80 * scale || rect.Left > area.Left + 180 * scale ||
                !Regex.IsMatch(label, "搜索|search", RegexOptions.IgnoreCase)) continue;
            if (field != null) return Result.SearchUnavailable;
            field = control;
        }
        if (field == null) return fields.Count == 0 ? SearchSurface(main, pid, sequence, target, scale) : Result.SearchUnavailable;
        object pattern;
        if (!field.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) return Result.SearchUnavailable;
        var value = (ValuePattern)pattern;
        if (value.Current.IsReadOnly || !String.IsNullOrEmpty(value.Current.Value)) return Result.SearchUnavailable;
        field.SetFocus();
        if (!Focused(main, field) || !SearchAllowed(main, pid, sequence)) return Result.Focus;
        value.SetValue(target);
        Thread.Sleep(450);
        if (!SearchAllowed(main, pid, sequence) || !Matches(value.Current.Value, target, false)) return Result.SearchResult;
        var results = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem));
        AutomationElement chosen = null;
        foreach (AutomationElement row in results) {
            var info = row.Current;
            var box = info.BoundingRectangle;
            if (info.ProcessId != pid || info.IsOffscreen || !info.IsEnabled || box.IsEmpty ||
                box.Left > area.Left + 180 * scale || box.Top < field.Current.BoundingRectangle.Bottom ||
                !Matches(info.Name, target, false)) continue;
            var parent = TreeWalker.ControlViewWalker.GetParent(row);
            if (parent == null || !Regex.IsMatch(parent.Current.ClassName + parent.Current.AutomationId +
                parent.Current.Name, "搜索|search|联系人|contacts", RegexOptions.IgnoreCase)) continue;
            if (chosen != null) return Result.SearchResult;
            chosen = row;
        }
        if (chosen == null || !Permit("RESULT", "OPEN") || !SearchAllowed(main, pid, sequence) ||
            !Matches(chosen.Current.Name, target, false)) return Result.SearchResult;
        if (chosen.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) ((InvokePattern)pattern).Invoke();
        else if (chosen.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) ((SelectionItemPattern)pattern).Select();
        else return Result.SearchResult;
        return Result.Ok;
    }

    internal static bool UniqueContact(List<LabelBox> lines, string name, out LabelBox hit) {
        hit = new LabelBox();
        bool contacts = false;
        int matches = 0;
        foreach (var line in lines) {
            string label = line.Text.Replace(" ", "");
            if (label == "联系人" || label == "微信好友" || label == "Contacts") { contacts = true; continue; }
            if (Regex.IsMatch(label, "^(群聊|聊天记录|公众号|最近使用|小程序|搜索网络|Groups|Messages)")) contacts = false;
            if (!Matches(line.Text, name, true)) continue;
            if (!contacts || ++matches > 1) return false;
            hit = line;
        }
        return matches == 1;
    }

    // The custom Qt canvas provides no edit controls. Require an exact placeholder, an I-beam
    // and a unique contact under the contacts heading. Never send Enter or click a guessed result.
    static Result SearchSurface(IntPtr main, uint pid, uint sequence, string name, double scale) {
        if (CheckChatSurface(main, AutomationElement.FromHandle(main), pid) != Result.Ok) return Result.SearchUnavailable;
        int left = (int)(65 * scale), top = (int)(9 * scale);
        int width = (int)(216 * scale), height = (int)(54 * scale);
        var labels = ReadRegion(main, pid, left, top, width, height);
        if (labels.Count != 1 || !Regex.IsMatch(labels[0].Text.Replace(" ", ""), "^(搜索|Search)$")) return Result.SearchUnavailable;
        if (!ClickLabel(main, pid, sequence, labels[0], true)) return Result.SearchUnavailable;
        Thread.Sleep(100);
        if (!SearchAllowed(main, pid, sequence) || SurfaceFocus(main, pid) == IntPtr.Zero) return Result.Focus;
        var chars = new List<Input>();
        foreach (var c in name) {
            if (Char.IsControl(c)) return Result.Stopped;
            chars.Add(Input.Character(c, false));
            chars.Add(Input.Character(c, true));
        }
        if (!SearchAllowed(main, pid, sequence) || SendInput((uint)chars.Count, chars.ToArray(),
            System.Runtime.InteropServices.Marshal.SizeOf(typeof(Input))) != chars.Count) return Result.SearchUnavailable;
        Thread.Sleep(480);
        if (!SearchAllowed(main, pid, sequence)) return Result.Foreground;
        var query = ReadRegion(main, pid, left, top, width, height);
        if (query.Count != 1 || !Matches(query[0].Text, name, true)) return Result.SearchResult;
        LabelBox hit;
        var lines = ReadRegion(main, pid, left, top + height, (int)(245 * scale), (int)(294 * scale));
        if (!UniqueContact(lines, name, out hit) || !Permit("RESULT", "OPEN")) return Result.SearchResult;
        return ClickLabel(main, pid, sequence, hit, false) ? Result.Ok : Result.SearchResult;
    }

    static bool ClickLabel(IntPtr window, uint pid, uint sequence, LabelBox label, bool requireBeam) {
        Position saved;
        var point = new Position(label.X, label.Y);
        if (!GetCursorPos(out saved) || !ClientToScreen(window, ref point) || !SearchAllowed(window, pid, sequence) ||
            !BelongsToSurface(WindowFromPoint(point), window, pid) || !SetCursorPos(point.x, point.y)) return false;
        try {
            Thread.Sleep(90);
            if (requireBeam && !TextCursor(point, LoadCursor(IntPtr.Zero, new IntPtr(32513)))) return false;
            if (!At(point) || !SearchAllowed(window, pid, sequence) || !BelongsToSurface(WindowFromPoint(point), window, pid)) return false;
            var buttons = new[] { new Input(0x02u), new Input(0x04u) };
            return SendInput(2, buttons, System.Runtime.InteropServices.Marshal.SizeOf(typeof(Input))) == 2;
        } finally {
            if (At(point) && !KeysHeld()) SetCursorPos(saved.x, saved.y);
        }
    }
}
