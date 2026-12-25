// 윈도우에 기본으로 있는 PowerShell로 띄우는 화면 도우미(#216). 한 줄에 요청 하나를 받아 한 줄로 답한다.
// UI Automation으로 앞 창의 누를 수 있는 것을 읽고, SendInput 스캔 코드로 입력한다.
// PowerShell 5.1의 컴파일러가 읽으므로 C# 5 문법만 쓴다.
const SOURCE = String.raw`
using System; using System.Collections.Generic; using System.Diagnostics; using System.Drawing; using System.Drawing.Imaging;
using System.IO; using System.IO.Pipes; using System.Runtime.InteropServices; using System.Security.Principal; using System.Text; using System.Threading;
using System.Web.Script.Serialization; using System.Windows.Automation;

public static class WamScreen {
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT key; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int needed);

  static readonly Dictionary<string, ushort> Keys = new Dictionary<string, ushort> {
    {"ctrl",0x11},{"shift",0x10},{"alt",0x12},{"win",0x5B},{"enter",0x0D},{"tab",0x09},{"esc",0x1B},{"space",0x20},{"backspace",0x08},{"delete",0x2E},{"insert",0x2D},
    {"left",0x25},{"up",0x26},{"right",0x27},{"down",0x28},{"home",0x24},{"end",0x23},{"pageup",0x21},{"pagedown",0x22},{"hangul",0x15},
    {"-",0xBD},{"=",0xBB},{"[",0xDB},{"]",0xDD},{";",0xBA},{"'",0xDE},{",",0xBC},{".",0xBE},{"/",0xBF},{"\\",0xDC},{"\u0060",0xC0}
  };
  static readonly HashSet<int> Extended = new HashSet<int> { 0x21,0x22,0x23,0x24,0x25,0x26,0x27,0x28,0x2D,0x2E,0x5B };
  static readonly List<Rectangle> Boxes = new List<Rectangle>();
  static IntPtr Listed = IntPtr.Zero;

  static ushort Vk(string key) {
    key = key.ToLowerInvariant(); ushort vk;
    if (Keys.TryGetValue(key, out vk)) return vk;
    if (key.Length == 1 && char.IsLetterOrDigit(key[0]) && key[0] < 128) return (ushort)char.ToUpperInvariant(key[0]);
    int number; if (key.Length > 1 && key[0] == 'f' && int.TryParse(key.Substring(1), out number) && number >= 1 && number <= 24) return (ushort)(0x6F + number);
    throw new Exception("모르는 키입니다: " + key);
  }
  // 사용자가 설치한 하드웨어 입력 드라이버(Interception). 없으면 SendInput을 쓴다.
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr LoadLibraryW(string file);
  [DllImport("interception.dll", CallingConvention = CallingConvention.Cdecl)] static extern IntPtr interception_create_context();
  [DllImport("interception.dll", CallingConvention = CallingConvention.Cdecl)] static extern int interception_send(IntPtr context, int device, byte[] stroke, uint count);
  [DllImport("interception.dll", CallingConvention = CallingConvention.Cdecl)] static extern uint interception_get_hardware_id(IntPtr context, int device, byte[] buffer, uint size);
  static IntPtr Driver = IntPtr.Zero; static int DriverKeyboard, DriverMouse; static string DriverError = "";
  static void OpenDriver(string file) {
    try {
      byte[] hash; using (System.Security.Cryptography.SHA256 sha = System.Security.Cryptography.SHA256.Create()) hash = sha.ComputeHash(File.ReadAllBytes(file));
      if (BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant() != Environment.GetEnvironmentVariable("WAM_SCREEN_DRIVER_SHA256")) { DriverError = "드라이버 파일이 확인된 것과 다릅니다."; return; }
      if (LoadLibraryW(file) == IntPtr.Zero) { DriverError = "드라이버 파일을 열지 못했습니다."; return; }
      IntPtr context = interception_create_context(); if (context == IntPtr.Zero) { DriverError = "드라이버가 켜져 있지 않습니다. 컴퓨터를 다시 시작해 주세요."; return; }
      byte[] id = new byte[1000]; for (int device = 1; device <= 20; device++) if (interception_get_hardware_id(context, device, id, 1000) > 0) { if (device <= 10) { if (DriverKeyboard == 0) DriverKeyboard = device; } else if (DriverMouse == 0) DriverMouse = device; }
      if (DriverKeyboard == 0 || DriverMouse == 0) { DriverError = "드라이버가 키보드와 마우스를 찾지 못했습니다."; return; }
      Driver = context;
    } catch (Exception error) { DriverError = error.Message; }
  }
  // 키보드·마우스 신호를 드라이버의 형식으로 바꾼다. 글자(유니코드) 입력은 실제 키가 아니라서 드라이버로 보낼 수 없다.
  static void SendDriver(INPUT input) {
    byte[] stroke = new byte[20]; int device;
    if (input.type == 1) { device = DriverKeyboard; BitConverter.GetBytes(input.u.key.scan).CopyTo(stroke, 0); BitConverter.GetBytes((ushort)(((input.u.key.flags & 2) != 0 ? 1 : 0) | ((input.u.key.flags & 1) != 0 ? 2 : 0))).CopyTo(stroke, 2); }
    else {
      device = DriverMouse; uint flags = input.u.mouse.dwFlags; ushort state = 0;
      if ((flags & 0x2) != 0) state |= 0x1; if ((flags & 0x4) != 0) state |= 0x2; if ((flags & 0x8) != 0) state |= 0x4; if ((flags & 0x10) != 0) state |= 0x8; if ((flags & 0x800) != 0) state |= 0x80;
      BitConverter.GetBytes(state).CopyTo(stroke, 0); BitConverter.GetBytes((ushort)((flags & 0x8000) != 0 ? 3 : 0)).CopyTo(stroke, 2); BitConverter.GetBytes(unchecked((short)input.u.mouse.mouseData)).CopyTo(stroke, 4);
      BitConverter.GetBytes(input.u.mouse.dx).CopyTo(stroke, 8); BitConverter.GetBytes(input.u.mouse.dy).CopyTo(stroke, 12);
    }
    if (interception_send(Driver, device, stroke, 1) != 1) throw new Exception("드라이버가 입력을 보내지 못했습니다.");
  }
  // 보낸 수가 모자라면 막힌 것이다. 권한이 더 높은 창이면 윈도우가 이유 없이 무시한다.
  static void Send(params INPUT[] inputs) {
    if (Driver != IntPtr.Zero && (inputs[0].type == 0 || (inputs[0].u.key.flags & 0x4) == 0)) { foreach (INPUT input in inputs) SendDriver(input); return; }
    if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) != inputs.Length) throw new Exception("윈도우가 입력을 막았습니다.");
  }
  static INPUT KeyInput(ushort vk, bool up) {
    INPUT input = new INPUT(); input.type = 1; input.u.key.scan = (ushort)MapVirtualKey(vk, 0);
    input.u.key.flags = 0x8u | (up ? 0x2u : 0u) | (Extended.Contains(vk) ? 0x1u : 0u); return input;
  }
  static INPUT Mouse(uint flags, int x, int y, int data) { INPUT input = new INPUT(); input.u.mouse.dx = x; input.u.mouse.dy = y; input.u.mouse.mouseData = unchecked((uint)data); input.u.mouse.dwFlags = flags; return input; }
  static void MoveTo(int x, int y) {
    int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
    Send(Mouse(0xC001, (int)Math.Round((x - left) * 65535.0 / Math.Max(1, width - 1)), (int)Math.Round((y - top) * 65535.0 / Math.Max(1, height - 1)), 0));
  }
  static bool Elevated(uint pid) {
    IntPtr process = OpenProcess(0x1000, false, pid), token; if (process == IntPtr.Zero) return true;
    try { int value, needed; if (!OpenProcessToken(process, 8, out token)) return true; try { return GetTokenInformation(token, 20, out value, 4, out needed) && value != 0; } finally { CloseHandle(token); } } finally { CloseHandle(process); }
  }
  static bool Admin() { return new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator); }

  static object List(int limit) {
    IntPtr window = GetForegroundWindow(); if (window == IntPtr.Zero) throw new Exception("앞에 열린 창이 없습니다.");
    uint pid; GetWindowThreadProcessId(window, out pid); string name = ""; try { name = Process.GetProcessById((int)pid).ProcessName; } catch { }
    bool blocked = Elevated(pid) && !Admin(); Boxes.Clear(); Listed = window;
    List<object> elements = new List<object>(); string title = "";
    CacheRequest cache = new CacheRequest(); cache.AutomationElementMode = AutomationElementMode.None;
    foreach (AutomationProperty property in new AutomationProperty[] { AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.BoundingRectangleProperty, AutomationElement.IsEnabledProperty, AutomationElement.IsPasswordProperty, AutomationElement.IsKeyboardFocusableProperty, AutomationElement.IsInvokePatternAvailableProperty }) cache.Add(property);
    AutomationElementCollection found;
    // 창은 캐시 밖에서 받아야 그 안을 찾을 수 있다. 안의 요소는 값만 한 번에 받아 빠르게 읽는다.
    AutomationElement root = AutomationElement.FromHandle(window); title = root.Current.Name ?? ""; System.Windows.Rect frame = root.Current.BoundingRectangle;
    Rectangle bounds = Rectangle.FromLTRB((int)frame.Left, (int)frame.Top, (int)frame.Right, (int)frame.Bottom);
    using (cache.Activate()) {
      found = root.FindAll(TreeScope.Descendants, new AndCondition(new PropertyCondition(AutomationElement.IsControlElementProperty, true), new PropertyCondition(AutomationElement.IsOffscreenProperty, false)));
    }
    foreach (AutomationElement element in found) {
      if (elements.Count >= limit) break;
      AutomationElement.AutomationElementInformation info = element.Cached; System.Windows.Rect r = info.BoundingRectangle;
      string role = info.ControlType.ProgrammaticName.Replace("ControlType.", "").ToLowerInvariant();
      bool action = info.IsKeyboardFocusable || (bool)element.GetCachedPropertyValue(AutomationElement.IsInvokePatternAvailableProperty);
      if (r.IsEmpty || r.Width < 2 || r.Height < 2 || (!action && (role != "text" || info.Name == "")) || (role == "pane" || role == "window")) continue;
      Rectangle box = Rectangle.Intersect(bounds, new Rectangle((int)r.X, (int)r.Y, (int)r.Width, (int)r.Height)); if (box.IsEmpty) continue;
      Boxes.Add(box); string label = info.Name ?? ""; if (label.Length > 200) label = label.Substring(0, 200);
      elements.Add(new { id = Boxes.Count, role = role, name = label, enabled = info.IsEnabled, action = action, password = info.IsPassword, box = new int[] { box.X, box.Y, box.Width, box.Height } });
    }
    return new { window = new { id = window.ToInt64().ToString(), title = title, app = name, blocked = blocked, box = new int[] { bounds.X, bounds.Y, bounds.Width, bounds.Height } }, elements = elements };
  }

  static int Int(Dictionary<string, object> step, string key, int fallback) { object value; return step.TryGetValue(key, out value) && value != null ? Convert.ToInt32(value) : fallback; }
  static string Str(Dictionary<string, object> step, string key) { object value; return step.TryGetValue(key, out value) && value != null ? Convert.ToString(value) : ""; }
  // 사용자가 Esc를 누르고 있으면 멈춘다.
  static void Pause(int ms) { Stopwatch watch = Stopwatch.StartNew(); do { if ((GetAsyncKeyState(0x1B) & 0x8000) != 0) throw new Exception("Esc를 눌러 멈췄습니다."); if (ms > 0) Thread.Sleep(Math.Min(ms, 10)); } while (watch.ElapsedMilliseconds < ms); }

  static void Step(Dictionary<string, object> step) {
    string type = Str(step, "type"); Pause(0);
    if (type == "wait") { Pause(Math.Min(Int(step, "ms", 100), 10000)); return; }
    if (GetForegroundWindow() != Listed) throw new Exception("그사이 앞 창이 바뀌어 멈췄습니다. 화면을 다시 읽어야 합니다.");
    if (type == "click" || type == "scroll" || type == "move") {
      int id = Int(step, "element", 0), x = Int(step, "x", int.MinValue), y = Int(step, "y", int.MinValue);
      if (id > 0) { if (id > Boxes.Count) throw new Exception("없는 요소입니다: " + id); Rectangle box = Boxes[id - 1]; x = box.X + box.Width / 2; y = box.Y + box.Height / 2; }
      if (step.ContainsKey("dx") && type == "move") Send(Mouse(0x1, Int(step, "dx", 0), Int(step, "dy", 0), 0));
      else if (x != int.MinValue && y != int.MinValue) { MoveTo(x, y); Thread.Sleep(15); }
      else if (type == "click" && !step.ContainsKey("here")) throw new Exception("누를 곳이 없습니다.");
      if (type == "scroll") Send(Mouse(0x800, 0, 0, -120 * Int(step, "amount", 3)));
      if (type == "click") {
        bool right = Str(step, "button") == "right";
        for (int i = 0; i < Math.Max(1, Math.Min(3, Int(step, "count", 1))); i++) { Send(Mouse(right ? 0x8u : 0x2u, 0, 0, 0)); Thread.Sleep(Math.Max(20, Math.Min(5000, Int(step, "hold", 20)))); Send(Mouse(right ? 0x10u : 0x4u, 0, 0, 0)); Thread.Sleep(30); }
      }
      return;
    }
    if (type == "key") {
      List<ushort> keys = new List<ushort>(); foreach (string key in Str(step, "keys").Split(' ')) if (key != "") keys.Add(Vk(key));
      int down = 0;
      try { foreach (ushort key in keys) { Send(KeyInput(key, false)); down++; Thread.Sleep(5); } Thread.Sleep(Math.Max(20, Math.Min(5000, Int(step, "hold", 20)))); }
      finally { while (down-- > 0) Send(KeyInput(keys[down], true)); }
      return;
    }
    if (type == "text") {
      foreach (char letter in Str(step, "text")) {
        if (letter == '\r') continue;
        if (letter == '\n') { Send(KeyInput(0x0D, false), KeyInput(0x0D, true)); continue; }
        INPUT down = new INPUT(); down.type = 1; down.u.key.scan = letter; down.u.key.flags = 0x4; INPUT up = down; up.u.key.flags = 0x6; Send(down, up);
      }
      return;
    }
    throw new Exception("모르는 동작입니다: " + type);
  }

  static int[] Numbers(Dictionary<string, object> request, string key) {
    object value; if (!request.TryGetValue(key, out value) || value == null) return null;
    List<int> numbers = new List<int>(); foreach (object item in (System.Collections.IEnumerable)value) numbers.Add(Convert.ToInt32(item)); return numbers.ToArray();
  }
  static object Shot(string file, int[] crop, int[] size) {
    if (crop != null && size != null) {
      using (Bitmap part = new Bitmap(crop[2], crop[3])) using (Bitmap small = new Bitmap(size[0], size[1])) {
        using (Graphics graphics = Graphics.FromImage(part)) graphics.CopyFromScreen(crop[0], crop[1], 0, 0, part.Size);
        using (Graphics graphics = Graphics.FromImage(small)) { graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic; graphics.DrawImage(part, 0, 0, size[0], size[1]); }
        small.Save(file, ImageFormat.Jpeg);
      }
      return new { file = file, box = crop };
    }
    int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
    using (Bitmap image = new Bitmap(width, height)) { using (Graphics graphics = Graphics.FromImage(image)) graphics.CopyFromScreen(left, top, 0, 0, image.Size); image.Save(file, ImageFormat.Png); }
    return new { file = file, box = new int[] { left, top, width, height } };
  }

  static object Handle(Dictionary<string, object> request) {
    string op = Str(request, "op");
    if (op == "list") return List(Int(request, "limit", 400));
    if (op == "shot") return Shot(Str(request, "file"), Numbers(request, "box"), Numbers(request, "size"));
    if (op == "act") { int done = 0; foreach (object step in (System.Collections.IEnumerable)request["steps"]) { Step((Dictionary<string, object>)step); done++; } return new { done = done }; }
    throw new Exception("모르는 요청입니다: " + op);
  }

  public static void Run() {
    try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
    UTF8Encoding utf8 = new UTF8Encoding(false); JavaScriptSerializer json = new JavaScriptSerializer(); json.MaxJsonLength = 32 * 1024 * 1024;
    // 관리자 권한으로 켰으면 표준 입출력 대신 파이프로 주고받는다.
    string pipe = Environment.GetEnvironmentVariable("WAM_SCREEN_PIPE"); Stream from, to;
    if (String.IsNullOrEmpty(pipe)) { from = Console.OpenStandardInput(); to = Console.OpenStandardOutput(); }
    else { NamedPipeClientStream client = new NamedPipeClientStream(".", pipe, PipeDirection.InOut); client.Connect(10000); from = client; to = client; }
    StreamReader input = new StreamReader(from, utf8); StreamWriter output = new StreamWriter(to, utf8); output.AutoFlush = true;
    string driver = Environment.GetEnvironmentVariable("WAM_SCREEN_DRIVER"); if (!String.IsNullOrEmpty(driver)) OpenDriver(driver);
    output.WriteLine(json.Serialize(new { ready = true, admin = Admin(), driver = Driver != IntPtr.Zero, driverError = DriverError })); string line;
    while ((line = input.ReadLine()) != null) {
      if (line.Trim() == "") continue; object id = null; Stopwatch watch = Stopwatch.StartNew();
      try { Dictionary<string, object> request = json.Deserialize<Dictionary<string, object>>(line); request.TryGetValue("id", out id); object result = Handle(request); output.WriteLine(json.Serialize(new { id = id, ms = watch.ElapsedMilliseconds, result = result })); }
      catch (Exception error) { output.WriteLine(json.Serialize(new { id = id, ms = watch.ElapsedMilliseconds, error = error.Message })); }
    }
  }
}
`;

// PowerShell 5.1은 BOM이 없으면 한글을 깨뜨린다.
export const WINDOWS_SCREEN_HELPER = `\ufeff$ErrorActionPreference = "Stop"
$source = @'
${SOURCE.trim()}
'@
Add-Type -TypeDefinition $source -ReferencedAssemblies System.Core, UIAutomationClient, UIAutomationTypes, WindowsBase, System.Drawing, System.Web.Extensions
[WamScreen]::Run()
`;
