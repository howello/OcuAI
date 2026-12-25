// Only the visible header / search area of the verified foreground window. No image files.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using Windows.Storage.Streams;
using Windows.Foundation;
using Windows.Media.Ocr;
using Windows.Graphics.Imaging;
using Windows.Globalization;

internal static partial class AssistantChatPaste
{
    internal struct LabelBox {
        public readonly string Text;
        public readonly int X, Y;
        public LabelBox(string text, int x, int y) { Text = text; X = x; Y = y; }
    }

    static OcrEngine engine;
    static List<LabelBox> ReadRegion(IntPtr window, uint pid, int x, int y, int width, int height) {
        var result = new List<LabelBox>();
        if (width < 20 || height < 10 || width > 4000 || height > 2400 || GetForegroundWindow() != window) return result;
        var origin = new Position(x, y);
        if (!ClientToScreen(window, ref origin)) return result;
        // Avoid reading an assistant popup or another window on top of the region.
        for (int i = 0; i <= 6; i++) {
            for (int j = 0; j <= 3; j++) {
                var point = new Position(origin.x + i * (width - 1) / 6, origin.y + j * (height - 1) / 3);
                if (GetAncestor(WindowFromPoint(point), 2) != window) return result;
            }
        }
        try {
            using (var bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb)) {
                using (var g = Graphics.FromImage(bitmap)) g.CopyFromScreen(origin.x, origin.y, 0, 0, bitmap.Size);
                if (GetForegroundWindow() == window && Owner(window) == pid) return ReadPixels(bitmap, x, y);
            }
        } catch (Exception) { result.Clear(); }
        return result;
    }

    internal static List<LabelBox> ReadPixels(Bitmap bitmap, int x, int y) {
        var result = new List<LabelBox>();
        int width = bitmap.Width, height = bitmap.Height;
        try {
            if (engine == null) {
                engine = OcrEngine.TryCreateFromLanguage(new Language("zh-Hans")) ?? OcrEngine.TryCreateFromUserProfileLanguages();
                if (engine == null) return result;
            }
            var data = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            var bytes = new byte[width * height * 4];
            try { Marshal.Copy(data.Scan0, bytes, 0, bytes.Length); }
            finally { bitmap.UnlockBits(data); }
            IBuffer buffer;
            using (var writer = new DataWriter()) {
                writer.WriteBytes(bytes);
                buffer = writer.DetachBuffer();
            }
            using (var image = SoftwareBitmap.CreateCopyFromBuffer(buffer, BitmapPixelFormat.Bgra8, width, height, BitmapAlphaMode.Ignore)) {
                var operation = engine.RecognizeAsync(image);
                for (int i = 0; i < 160 && operation.Status == AsyncStatus.Started; i++) System.Threading.Thread.Sleep(10);
                if (operation.Status != AsyncStatus.Completed) return result;
                var recognized = operation.GetResults();
                foreach (var line in recognized.Lines) {
                    var word = line.Words[0].BoundingRect;
                    result.Add(new LabelBox(line.Text, x + (int)(word.X + word.Width / 2), y + (int)(word.Y + word.Height / 2)));
                }
            }
        } catch (Exception) { result.Clear(); }
        return result;
    }
}
