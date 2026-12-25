// Pure matching, simulated hover/press, and IPC. Never enumerate, focus or type into a real window.
using System;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation;
using SurfaceChild = AssistantChatPaste.SurfaceChild;
using Position = AssistantChatPaste.Position;
using Result = AssistantChatPaste.Result;

internal static class AssistantPasteFixture
{
    static void Check(bool value) {
        if (!value) throw new Exception("Unexpected composer or key sequence");
    }

    static void CheckSurface() {
        var pane = new SurfaceChild(ControlType.Pane);
        var title = new SurfaceChild(ControlType.TitleBar, true);
        Check(AssistantChatPaste.IsPaneLayout(pane, pane));
        Check(AssistantChatPaste.IsPaneLayout(pane, pane, title));
        Check(AssistantChatPaste.IsPaneLayout(title, pane, pane, pane, pane));
        Check(!AssistantChatPaste.IsPaneLayout(title));
        Check(!AssistantChatPaste.IsPaneLayout(pane, new SurfaceChild(ControlType.TitleBar)));
        Check(!AssistantChatPaste.IsPaneLayout(pane, title, new SurfaceChild(ControlType.Edit, true)));
        Check(!AssistantChatPaste.IsPaneLayout(pane, new SurfaceChild(ControlType.Window)));
        Check(!AssistantChatPaste.IsPaneLayout(pane, pane, pane, pane, pane));
        var origin = new Position(-1800, -25);
        int checks = 0, clicks = 0;
        var result = AssistantChatPaste.LocateTextRow(origin, 1500, 1050, 1.5, point => {
            Check(point.y == -25 + 1050 - 128);
            Check(point.x == -1800 + (++checks == 1 ? 1110 : 930));
            return Result.Ok;
        }, point => {
            Check(checks == 2 && point.x == -870);
            clicks++;
            return Result.Ok;
        });
        Check(result == Result.Ok && clicks == 1);
        foreach (var failure in new[] { Result.NoTextCursor, Result.Moved, Result.Focus, Result.Changed, Result.Covered }) {
            checks = 0;
            result = AssistantChatPaste.LocateTextRow(origin, 1000, 750, 1,
                point => ++checks == 1 ? Result.Ok : failure, point => { clicks++; return Result.Ok; });
            Check(result == failure && clicks == 1);
        }
        checks = 0;
        result = AssistantChatPaste.LocateTextRow(origin, 1000, 750, 1,
            point => ++checks == 1 ? Result.Covered : Result.Ok, point => { clicks++; return Result.Ok; });
        Check(result == Result.Ok && checks == 3 && clicks == 2);
        result = AssistantChatPaste.LocateTextRow(origin, 400, 300, 1, point => Result.Ok, point => { clicks++; return Result.Ok; });
        Check(result == Result.TooSmall && clicks == 2);
    }

    static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--protocol") {
            // Simulate a surface without calling any native APIs.
            return AssistantChatPaste.Permit("HOVER", "CHECK") && AssistantChatPaste.Permit("FOCUS", "CLICK") &&
                AssistantChatPaste.Permit("READY", "PASTE") ? 0 : 1;
        }
        CheckSurface();
        using (var synthetic = new System.Drawing.Bitmap(380, 64)) {
            using (var g = System.Drawing.Graphics.FromImage(synthetic))
            using (var font = new System.Drawing.Font("Microsoft YaHei", 17)) {
                g.Clear(System.Drawing.Color.White);
                g.DrawString("模拟咨询客户", font, System.Drawing.Brushes.Black, 9, 14);
            }
            var sw = System.Diagnostics.Stopwatch.StartNew();
            var lines = AssistantChatPaste.ReadPixels(synthetic, 0, 0);
            Console.WriteLine("Synthetic local OCR exact match: {0}, {1}ms", lines.Count == 1 &&
                lines[0].Text.Replace(" ", "") == "模拟咨询客户", sw.ElapsedMilliseconds);
        }
        var window = new Rect(-1200, 20, 1080, 810);
        var bottom = new Rect(-780, 615, 650, 156);
        Check(AssistantChatPaste.Composer("chat_input_field", "Edit", window, bottom));
        Check(AssistantChatPaste.Composer("", "mmui::ChatInputField", window, bottom));
        Check(!AssistantChatPaste.Composer("SearchInput", "RichEditComponent", window, bottom));
        Check(!AssistantChatPaste.Composer("", "Edit", window, bottom));
        Check(!AssistantChatPaste.Composer("chat_input_field", "Edit", window, Rect.Empty));
        Check(!AssistantChatPaste.Composer("", "RichEditComponent", window, new Rect(-1080, 35, 300, 36)));
        Check(Marshal.SizeOf(typeof(AssistantChatPaste.Input)) == (IntPtr.Size == 8 ? 40 : 28));
        Check(AssistantChatPaste.Matches("模 拟 客 户", "模拟客户", true));
        Check(!AssistantChatPaste.Matches("模拟客户（5）", "模拟客户", true));
        Check(!AssistantChatPaste.Matches("模拟客户（5）", "模拟客户（5）", true));
        Check(!AssistantChatPaste.Matches("模拟客户甲", "模拟客户", false));
        var labels = new System.Collections.Generic.List<AssistantChatPaste.LabelBox>();
        AssistantChatPaste.LabelBox hit;
        labels.Add(new AssistantChatPaste.LabelBox("联系人", 75, 96));
        labels.Add(new AssistantChatPaste.LabelBox("模拟客户", 127, 142));
        Check(AssistantChatPaste.UniqueContact(labels, "模拟客户", out hit) && hit.X == 127);
        labels.Add(new AssistantChatPaste.LabelBox("模拟客户", 127, 195));
        Check(!AssistantChatPaste.UniqueContact(labels, "模拟客户", out hit));
        labels.RemoveAt(2);
        labels[0] = new AssistantChatPaste.LabelBox("群聊", 75, 96);
        Check(!AssistantChatPaste.UniqueContact(labels, "模拟客户", out hit));
        var replace = AssistantChatPaste.ReplaceAndPaste();
        int[] replaceKeys = { 0x11, 0x41, 0x41, 0x56, 0x56, 0x11 };
        Check(replace.Length == replaceKeys.Length);
        for (int i = 0; i < replace.Length; ++i) Check(replace[i].Key == replaceKeys[i]);
        var batch = AssistantChatPaste.AppendAndPaste();
        int[] keys = { 0x11, 0x23, 0x23, 0x56, 0x56, 0x11 };
        int[] flags = { 0, 1, 3, 0, 2, 2 };
        Check(batch.Length == keys.Length);
        for (int i = 0; i < batch.Length; ++i) Check(batch[i].Key == keys[i] && batch[i].Flags == flags[i]);
        Console.WriteLine("PASS header, duplicate and group guards, search, DPI, pointer, focus, replace/append, no Enter");
        return 0;
    }
}
