import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ScreenHelper, type ScreenView } from "../src/server/services/screen/screen-helper";

// 시험용 창만 띄워 화면 읽기와 입력을 실제로 확인한다(#216). 다른 창은 건드리지 않는다.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-screen-"));
const output = path.join(root, "result.txt");
const WINDOW = `\ufeffAdd-Type -AssemblyName System.Windows.Forms, System.Drawing
$form = New-Object Windows.Forms.Form; $form.Text = "WAM 화면 시험"; $form.Width = 480; $form.Height = 320; $form.TopMost = $true; $form.StartPosition = "CenterScreen"
$box = New-Object Windows.Forms.TextBox; $box.AccessibleName = "이름"; $box.Left = 20; $box.Top = 20; $box.Width = 300; $form.Controls.Add($box)
$save = New-Object Windows.Forms.Button; $save.Text = "저장"; $save.Left = 20; $save.Top = 80; $save.Width = 120; $save.Height = 40; $form.Controls.Add($save)
$other = New-Object Windows.Forms.Button; $other.Text = "취소"; $other.Left = 160; $other.Top = 80; $other.Width = 120; $other.Height = 40; $form.Controls.Add($other)
$save.Add_Click({ [IO.File]::WriteAllText("${output.replaceAll("\\", "\\\\")}", "저장:" + $box.Text) })
$other.Add_Click({ [IO.File]::WriteAllText("${output.replaceAll("\\", "\\\\")}", "취소") })
$form.Add_Shown({ $form.Activate(); $box.Focus() }); [Windows.Forms.Application]::Run($form)
`;
const MAC = process.platform === "darwin";
const LINUX = process.platform === "linux";
// 리눅스 시험 창. 도우미와 같은 GTK로 만든다.
const GTK = `import gi, sys
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk
window = Gtk.Window(title="WAM 화면 시험"); window.set_default_size(480, 240); window.set_position(Gtk.WindowPosition.CENTER)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=20); window.add(box)
entry = Gtk.Entry(); entry.get_accessible().set_name("이름"); box.pack_start(entry, False, False, 0)
row = Gtk.Box(spacing=12); box.pack_start(row, False, False, 0)
def write(value): open(sys.argv[1], "w", encoding="utf-8").write(value)
save = Gtk.Button(label="저장"); save.connect("clicked", lambda _: write("저장:" + entry.get_text())); row.pack_start(save, False, False, 0)
cancel = Gtk.Button(label="취소"); cancel.connect("clicked", lambda _: write("취소")); row.pack_start(cancel, False, False, 0)
window.connect("destroy", Gtk.main_quit); window.show_all(); window.present(); Gtk.main()
`;
const script = path.join(root, LINUX ? "window.py" : "window.ps1"); fs.writeFileSync(script, LINUX ? GTK : WINDOW);
const window = MAC ? spawn("/usr/bin/osascript", ["-e", 'activate', "-e", 'display dialog "이름" default answer "" buttons {"취소", "저장"} with title "WAM 화면 시험"'], { stdio: ["ignore", "pipe", "inherit"] })
  : LINUX ? spawn("python3", [script, output], { stdio: "inherit" }) : spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { stdio: "inherit" });
let answer = ""; window.stdout?.setEncoding("utf8").on("data", (chunk: string) => { answer += chunk; });
const helper = new ScreenHelper(root);
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const timed = async <T>(label: string, run: () => Promise<T>): Promise<T> => { const at = performance.now(); try { return await run(); } finally { console.log(`${label} ${(performance.now() - at).toFixed(0)}ms`); } };

// JPEG의 크기 정보(SOF)를 찾는다.
function jpegSize(data: Buffer): [number, number] {
  for (let at = 2; at < data.length - 9; at += 2 + data.readUInt16BE(at + 2)) if (data[at + 1]! >= 0xc0 && data[at + 1]! <= 0xc2) return [data.readUInt16BE(at + 7), data.readUInt16BE(at + 5)];
  throw new Error("JPEG 그림이 아닙니다.");
}

const ready = (view: ScreenView | null): boolean => Boolean(view?.elements.some((element) => element.name === "저장"));

async function main(): Promise<void> {
  let view: ScreenView | null = null;
  for (let attempt = 0; attempt < 20 && !ready(view); attempt += 1) { view = await timed("목록", () => helper.list()).catch((error: Error) => { console.log(error.message); return null; }); if (view) console.log(view.window.app, JSON.stringify(view.window.title), view.elements.length); if (!ready(view)) await wait(1_000); }
  await helper.shot(path.join(root, "screen.png")).then(() => fs.copyFileSync(path.join(root, "screen.png"), "screen-check.png")).catch((error: Error) => console.log("화면 찍기 실패", error.message));
  if (!view || !ready(view)) throw new Error("시험 창이 앞에 오지 않았습니다.");
  // 앞 창만 잘라 줄여 찍기. JPEG 머리말에서 크기를 읽어 요청한 크기와 같은지 본다.
  const crop = path.join(root, "window.jpg"); const [, , width, height] = view.window.box; const size = [Math.round(width / 2), Math.round(height / 2)];
  await timed("창만 찍기", () => helper.shot(crop, { box: view!.window.box, size }));
  const taken = jpegSize(fs.readFileSync(crop)); console.log("창 그림", taken.join("x"));
  fs.copyFileSync(crop, "screen-window.jpg");
  if (taken[0] !== size[0] || taken[1] !== size[1]) throw new Error(`창 그림의 크기가 다릅니다: ${taken.join("x")} / ${size.join("x")}`);
  for (const item of view.elements) console.log(item.id, item.role, JSON.stringify(item.name), item.box.join(","));
  for (let round = 0; round < 3; round += 1) view = await timed("다시 읽기", () => helper.list());
  const find = (name: string, role: string): number => { const item = view!.elements.find((element) => (element.name === name || (MAC && role === "edit")) && element.role === role); if (!item) throw new Error(`${name}을 찾지 못했습니다.`); return item.id; };
  await timed("입력과 클릭", () => helper.act([{ type: "click", element: find("이름", "edit") }, { type: "text", text: "지울 글" }, { type: "key", keys: MAC ? "cmd a" : "shift home" }, { type: "text", text: "한글 abc 😀" }, { type: "key", keys: MAC ? "right" : "end" }, { type: "key", keys: "1" }, { type: "click", element: find("저장", "button") }]));
  for (let attempt = 0; attempt < 20 && !fs.existsSync(output) && !answer; attempt += 1) await wait(100);
  const saved = MAC ? answer.trim() : fs.existsSync(output) ? fs.readFileSync(output, "utf8") : "(없음)";
  console.log("결과", saved, "관리자", helper.admin);
  if (saved !== (MAC ? "button returned:저장, text returned:한글 abc 😀1" : "저장:한글 abc 😀1")) throw new Error("입력한 글이 다릅니다.");
  if (process.platform === "win32") {
    // 관리자 권한으로 켜서 파이프로 주고받는지 본다. GitHub 윈도우는 확인 창 없이 관리자 권한을 준다.
    helper.configure(true);
    view = await timed("관리자로 켜고 읽기", () => helper.list());
    await helper.act([{ type: "click", element: find("이름", "edit") }, { type: "key", keys: "shift home" }, { type: "text", text: "관리자 입력" }, { type: "click", element: find("저장", "button") }]);
    await wait(500);
    const elevated = fs.readFileSync(output, "utf8"); console.log("관리자 결과", elevated, "관리자", helper.admin);
    if (elevated !== "저장:관리자 입력" || !helper.admin) throw new Error("관리자 권한으로 입력하지 못했습니다.");
  }
  window.kill(); await wait(1_500);
  const blocked = await helper.act([{ type: "click", x: 5, y: 5 }]).then(() => "", (error: Error) => error.message);
  if (!/앞 창이 바뀌어|앞에 열린 창이 없/.test(blocked)) throw new Error(`창이 바뀌어도 눌렀습니다: ${blocked}`);
  console.log("화면 조작 검사 통과");
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; }).finally(() => { helper.stop(); window.kill(); });
