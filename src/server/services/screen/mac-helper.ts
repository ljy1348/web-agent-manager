// 맥에 기본으로 있는 osascript(JavaScript)로 띄우는 화면 도우미(#216). 주고받는 형식은 윈도우 도우미와 같다.
// 손쉬운 사용 기능으로 앞 창의 누를 수 있는 것을 읽고, 키보드·마우스 신호를 하드웨어 입력 자리에 넣는다.
export const MAC_SCREEN_HELPER = String.raw`
ObjC.import("Cocoa"); ObjC.import("ApplicationServices");
ObjC.bindFunction("CGEventKeyboardSetUnicodeString", ["void", ["void *", "unsigned long", "void *"]]);
const NAMES = $(["AXRole", "AXTitle", "AXDescription", "AXValue", "AXFrame", "AXEnabled", "AXChildren", "AXSubrole", "AXPlaceholderValue", "AXHelp"]);
const ROLES = { textfield: "edit", textarea: "edit", searchfield: "edit", statictext: "text", link: "hyperlink", popupbutton: "combobox", menubutton: "button", image: "image" };
const ACTIONS = new Set(["button", "edit", "hyperlink", "combobox", "checkbox", "radiobutton", "menuitem", "slider", "tab", "disclosuretriangle", "incrementor", "cell", "row", "colorwell", "switch"]);
const KEYS = { a:0,s:1,d:2,f:3,h:4,g:5,z:6,x:7,c:8,v:9,b:11,q:12,w:13,e:14,r:15,y:16,t:17,1:18,2:19,3:20,4:21,6:22,5:23,"=":24,9:25,7:26,"-":27,8:28,0:29,"]":30,o:31,u:32,"[":33,i:34,p:35,enter:36,l:37,j:38,"'":39,k:40,";":41,"\\":42,",":43,"/":44,n:45,m:46,".":47,tab:48,space:49,"\u0060":50,backspace:51,esc:53,
  f1:122,f2:120,f3:99,f4:118,f5:96,f6:97,f7:98,f8:100,f9:101,f10:109,f11:103,f12:111,home:115,pageup:116,delete:117,end:119,pagedown:121,left:123,right:124,down:125,up:126 };
const MODIFIERS = { cmd: [55, 0x100000], win: [55, 0x100000], shift: [56, 0x20000], alt: [58, 0x80000], ctrl: [59, 0x40000] };
let boxes = [], listed = "";

const text = (value) => { const plain = value && value.js; return typeof plain === "string" ? plain : ""; };
function attribute(element, name) { const out = Ref(); return $.AXUIElementCopyAttributeValue(element, $(name), out) === 0 ? ObjC.castRefToObject(out[0]) : null; }
function attributes(element) { const out = Ref(); if ($.AXUIElementCopyMultipleAttributeValues(element, NAMES, 0, out) !== 0) return null; const values = ObjC.castRefToObject(out[0]); return Array.from({ length: values.count }, (_, index) => values.objectAtIndex(index)); }
// AXFrame 값은 구조체라 설명 글에서 숫자를 읽는다.
function frame(value) { const found = /x:(-?[\d.]+) y:(-?[\d.]+) w:(-?[\d.]+) h:(-?[\d.]+)/.exec(value ? text(value.description) : ""); return found ? found.slice(1).map((number) => Math.round(Number(number))) : null; }
function clip(box, bounds) { const x = Math.max(box[0], bounds[0]), y = Math.max(box[1], bounds[1]), right = Math.min(box[0] + box[2], bounds[0] + bounds[2]), bottom = Math.min(box[1] + box[3], bounds[1] + bounds[3]); return right - x >= 2 && bottom - y >= 2 ? [x, y, right - x, bottom - y] : null; }

function front() {
  if (!$.AXIsProcessTrusted()) throw new Error("맥이 화면 조작을 막고 있습니다. 시스템 설정 → 개인정보 보호 및 보안 → 손쉬운 사용에서 허용해 주세요.");
  const windows = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0));
  for (let index = 0; index < windows.count; index += 1) {
    const info = windows.objectAtIndex(index); const layer = info.objectForKey("kCGWindowLayer").js;
    // 0은 보통 창, 8은 대화창이다. 그 위는 Dock과 메뉴 막대다.
    if (layer < 0 || layer > 8) continue;
    const pid = info.objectForKey("kCGWindowOwnerPID").js, app = $.AXUIElementCreateApplication(pid);
    const window = attribute(app, "AXFocusedWindow") || attribute(app, "AXMainWindow"); if (!window) continue;
    return { pid, name: text(info.objectForKey("kCGWindowOwnerName")), number: String(info.objectForKey("kCGWindowNumber").js), window };
  }
  throw new Error("앞에 열린 창이 없습니다.");
}

function list(limit) {
  const { name, number, window } = front(); const bounds = frame(attribute(window, "AXFrame")); if (!bounds) throw new Error("창 위치를 읽지 못했습니다.");
  boxes = []; listed = number; const elements = [], queue = [window], until = Date.now() + 3000;
  while (queue.length && elements.length < limit && Date.now() < until) {
    const element = queue.shift(), values = attributes(element); if (!values) continue;
    const rawRole = text(values[0]).replace(/^AX/, "").toLowerCase(), role = ROLES[rawRole] || rawRole, box = frame(values[4]), visible = box && clip(box, bounds);
    if (box && !visible && box[2] > 0 && box[3] > 0) continue;
    const children = values[6]; if (children && children.isKindOfClass($.NSArray)) for (let index = 0; index < children.count; index += 1) queue.push(children.objectAtIndex(index));
    const password = text(values[7]) === "AXSecureTextField", action = ACTIONS.has(role);
    const label = text(values[1]) || text(values[2]) || (password ? "" : role === "edit" ? text(values[8]) || text(values[9]) : text(values[3])) || text(values[9]);
    if (!visible || (!action && (role !== "text" || !label))) continue;
    boxes.push(visible); elements.push({ id: boxes.length, role, name: label.slice(0, 200), enabled: !values[5] || values[5].js !== false, action, password, box: visible });
  }
  return { window: { id: number, title: text(attribute(window, "AXTitle")), app: name, blocked: false, box: bounds }, elements };
}

const post = (event) => $.CGEventPost(0, event);
function pause(ms) { const until = Date.now() + ms; do { if ($.CGEventSourceKeyState(1, 53)) throw new Error("Esc를 눌러 멈췄습니다."); if (ms > 0) delay(Math.min(ms, 10) / 1000); } while (Date.now() < until); }
const held = (step) => Math.max(20, Math.min(5000, step.hold || 20)) / 1000;
let cursor = null;
function pointer(type, point, button, count) { const event = $.CGEventCreateMouseEvent($(), type, { x: point[0], y: point[1] }, button); if (count) $.CGEventSetIntegerValueField(event, 1, count); post(event); cursor = point; }
function position() { const at = $.CGEventGetLocation($.CGEventCreate($())); return [at.x, at.y]; }

function run(step) {
  pause(0);
  if (step.type === "wait") return pause(Math.min(step.ms || 100, 10000));
  if (front().number !== listed) throw new Error("그사이 앞 창이 바뀌어 멈췄습니다. 화면을 다시 읽어야 합니다.");
  if (step.type === "click" || step.type === "move" || step.type === "scroll") {
    let point = null;
    if (step.element) { const box = boxes[step.element - 1]; if (!box) throw new Error("없는 요소입니다: " + step.element); point = [box[0] + box[2] / 2, box[1] + box[3] / 2]; }
    else if (step.x !== undefined && step.y !== undefined) point = [step.x, step.y];
    if (step.type === "move" && step.dx !== undefined) {
      const at = position(), event = $.CGEventCreateMouseEvent($(), 5, { x: at[0] + step.dx, y: at[1] + (step.dy || 0) }, 0);
      $.CGEventSetIntegerValueField(event, 4, step.dx); $.CGEventSetIntegerValueField(event, 5, step.dy || 0); return post(event);
    }
    if (point) { pointer(5, point, 0); delay(0.015); } else if (step.type === "click" && !step.here) throw new Error("누를 곳이 없습니다.");
    if (step.type === "scroll") { const event = $.CGEventCreateScrollWheelEvent2($(), 1, 1, -3 * step.amount, 0, 0); return post(event); }
    if (step.type === "click") { const at = point || position(), right = step.button === "right"; for (let count = 1; count <= Math.max(1, Math.min(3, step.count || 1)); count += 1) { pointer(right ? 3 : 1, at, right ? 1 : 0, count); delay(held(step)); pointer(right ? 4 : 2, at, right ? 1 : 0, count); delay(0.03); } }
    return;
  }
  if (step.type === "key") {
    const names = step.keys.toLowerCase().split(" ").filter(Boolean); let flags = 0; const down = [];
    try {
      for (const name of names) { const modifier = MODIFIERS[name], code = modifier ? modifier[0] : KEYS[name]; if (code === undefined) throw new Error("모르는 키입니다: " + name); if (modifier) flags |= modifier[1]; const event = $.CGEventCreateKeyboardEvent($(), code, true); $.CGEventSetFlags(event, flags); post(event); down.push([code, modifier]); delay(0.005); }
      delay(held(step));
    } finally { while (down.length) { const [code, modifier] = down.pop(); if (modifier) flags &= ~modifier[1]; const event = $.CGEventCreateKeyboardEvent($(), code, false); $.CGEventSetFlags(event, flags); post(event); } }
    return;
  }
  if (step.type === "text") {
    for (const line of step.text.replace(/\r/g, "").split(/(\n)/)) {
      if (line === "\n") { run({ type: "key", keys: "enter" }); continue; }
      // 한 번에 스무 자까지 보낼 수 있다. 이모지가 반으로 나뉘지 않게 글자 단위로 끊는다.
      let chunk = ""; const flush = () => { if (!chunk) return; const data = $(chunk).dataUsingEncoding($.NSUTF16LittleEndianStringEncoding); for (const down of [true, false]) { const event = $.CGEventCreateKeyboardEvent($(), 0, down); $.CGEventSetFlags(event, 0); $.CGEventKeyboardSetUnicodeString(event, chunk.length, data.bytes); post(event); } delay(0.005); chunk = ""; };
      for (const letter of line) { if (chunk.length + letter.length > 20) flush(); chunk += letter; } flush();
    }
    return;
  }
  throw new Error("모르는 동작입니다: " + step.type);
}

function launch(command, args) { const task = $.NSTask.launchedTaskWithLaunchPathArguments(command, $(args)); task.waitUntilExit; return task.terminationStatus === 0; }
function shot(file, box, size) {
  if (!launch("/usr/sbin/screencapture", box ? ["-x", "-t", "jpg", "-R", box.join(","), file] : ["-x", file])) throw new Error("화면을 찍지 못했습니다. 시스템 설정 → 개인정보 보호 및 보안 → 화면 기록에서 허용해 주세요.");
  // 레티나 화면은 두 배로 찍히므로 요소 위치와 맞게 줄인다.
  if (box) { launch("/usr/bin/sips", ["-z", String(size[1]), String(size[0]), file]); return { file, box }; } const whole = $.CGDisplayBounds($.CGMainDisplayID()); return { file, box: [0, 0, whole.size.width, whole.size.height] };
}
function handle(request) {
  if (request.op === "list") return list(request.limit || 400);
  if (request.op === "shot") return shot(request.file, request.box, request.size);
  if (request.op === "act") { let done = 0; for (const step of request.steps) { run(step); done += 1; } return { done }; }
  throw new Error("모르는 요청입니다: " + request.op);
}

function run_loop() {
  const input = $.NSFileHandle.fileHandleWithStandardInput, output = $.NSFileHandle.fileHandleWithStandardOutput, newline = $("\n").dataUsingEncoding(4);
  const say = (value) => output.writeData($(JSON.stringify(value) + "\n").dataUsingEncoding(4));
  let buffer = $.NSMutableData.alloc.init; say({ ready: true, admin: false });
  for (;;) {
    const data = input.availableData; if (data.length == 0) return;
    buffer.appendData(data);
    for (;;) {
      const at = buffer.rangeOfDataOptionsRange(newline, 0, $.NSMakeRange(0, buffer.length)); if (at.length == 0) break;
      const line = $.NSString.alloc.initWithDataEncoding(buffer.subdataWithRange($.NSMakeRange(0, at.location)), 4).js;
      buffer.replaceBytesInRangeWithBytesLength($.NSMakeRange(0, Number(at.location) + 1), $(), 0);
      if (!line.trim()) continue; const started = Date.now(); let id = null;
      try { const request = JSON.parse(line); id = request.id; const result = handle(request); say({ id, ms: Date.now() - started, result }); } catch (error) { say({ id, ms: Date.now() - started, error: String(error.message || error) }); }
    }
  }
}
run_loop();
`;
