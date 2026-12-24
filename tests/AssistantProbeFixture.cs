using System;
using System.Drawing;
using System.Linq;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;

// Exercises only a synthetic window created in this process, never the user's active application.
internal class AssistantProbeFixture : Form {
    protected override bool ShowWithoutActivation { get { return true; } }

    [STAThread]
    static int Main() {
        int result = 1;
        using (var form = new AssistantProbeFixture()) {
            form.ShowInTaskbar = false;
            form.Opacity = 0;
            form.StartPosition = FormStartPosition.Manual;
            form.Location = new Point(20, 20);
            form.Size = new Size(810, 480);
            form.FormBorderStyle = FormBorderStyle.None;
            var header = new Label { Text = "Synthetic title", Left = 320, Top = 18, Width = 200 };
            var body = new Label { Text = "Excluded body", Left = 320, Top = 200, Width = 200 };
            var edit = new TextBox { Text = "Excluded input", Left = 430, Top = 42 };
            var list = new ListBox { Left = 20, Top = 70, Width = 165, Height = 180 };
            list.Items.Add("Unselected");
            list.Items.Add("Selected");
            list.SelectedIndex = 1;
            form.Controls.AddRange(new Control[] { header, body, edit, list });
            form.Shown += delegate {
                IntPtr handle = form.Handle;
                ThreadPool.QueueUserWorkItem(delegate {
                    try {
                        var labels = AssistantChatProbe.ReadLabels(AutomationElement.FromHandle(handle), 1).ToArray();
                        if (labels.Contains("Synthetic title") && labels.Contains("Selected") &&
                            !labels.Contains("Unselected") && !labels.Any(x => x.StartsWith("Excluded"))) {
                            result = 0;
                            Console.WriteLine("PASS Windows UIA synthetic title, selected row, body and input excluded");
                        } else {
                            Console.Error.WriteLine("Fixture title={0}, selected={1}, count={2}",
                                labels.Contains("Synthetic title"), labels.Contains("Selected"), labels.Length);
                        }
                    } catch (Exception ex) {
                        Console.Error.WriteLine(ex.GetType().Name);
                    } finally {
                        form.BeginInvoke(new Action(form.Close));
                    }
                });
            };
            Application.Run(form);
        }
        return result;
    }
}
