// 리눅스 데스크톱에 보통 깔려 있는 Python과 GTK 묶음으로 띄우는 화면 도우미(#216). 주고받는 형식은 윈도우 도우미와 같다.
// 접근성 기능(AT-SPI)으로 앞 창의 누를 수 있는 것을 읽고, XTEST로 키보드·마우스 신호를 넣는다. Xorg 화면에서만 된다.
export const LINUX_SCREEN_HELPER = String.raw`
import ctypes, json, os, sys, time
os.environ["GDK_SCALE"] = "1"; os.environ["GDK_BACKEND"] = "x11"

def say(value):
    sys.stdout.buffer.write((json.dumps(value, ensure_ascii=False) + "\n").encode("utf-8", "replace")); sys.stdout.buffer.flush()

try:
    import gi
    gi.require_version("Atspi", "2.0"); gi.require_version("Gdk", "3.0")
    from gi.repository import Atspi, Gdk, GdkPixbuf
    X = ctypes.CDLL("libX11.so.6"); T = ctypes.CDLL("libXtst.so.6")
except Exception:
    say({"fatal": "화면 조작에 필요한 프로그램이 없습니다. 우분투와 데비안은 sudo apt install python3-gi gir1.2-atspi-2.0 gir1.2-gtk-3.0 at-spi2-core libxtst6 로 설치해 주세요."}); sys.exit(0)

P, L, I = ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int
def bind(library, name, result, *arguments):
    call = getattr(library, name); call.restype = result; call.argtypes = arguments; return call
open_display = bind(X, "XOpenDisplay", P, ctypes.c_char_p); root_window = bind(X, "XDefaultRootWindow", L, P); intern = bind(X, "XInternAtom", L, P, ctypes.c_char_p, I)
get_property = bind(X, "XGetWindowProperty", I, P, L, L, ctypes.c_long, ctypes.c_long, I, L, ctypes.POINTER(L), ctypes.POINTER(I), ctypes.POINTER(L), ctypes.POINTER(L), ctypes.POINTER(P))
free = bind(X, "XFree", I, P); sync = bind(X, "XSync", I, P, I); to_keysym = bind(X, "XStringToKeysym", L, ctypes.c_char_p); to_keycode = bind(X, "XKeysymToKeycode", ctypes.c_ubyte, P, L)
geometry = bind(X, "XGetGeometry", I, P, L, ctypes.POINTER(L), ctypes.POINTER(I), ctypes.POINTER(I), ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint))
translate = bind(X, "XTranslateCoordinates", I, P, L, L, I, I, ctypes.POINTER(I), ctypes.POINTER(I), ctypes.POINTER(L)); keymap = bind(X, "XQueryKeymap", I, P, ctypes.c_char_p)
key_range = bind(X, "XDisplayKeycodes", I, P, ctypes.POINTER(I), ctypes.POINTER(I)); get_mapping = bind(X, "XGetKeyboardMapping", ctypes.POINTER(L), P, ctypes.c_ubyte, I, ctypes.POINTER(I))
set_mapping = bind(X, "XChangeKeyboardMapping", I, P, I, I, ctypes.POINTER(L), I); fake_key = bind(T, "XTestFakeKeyEvent", I, P, ctypes.c_uint, I, L); fake_button = bind(T, "XTestFakeButtonEvent", I, P, ctypes.c_uint, I, L)
fake_motion = bind(T, "XTestFakeMotionEvent", I, P, I, I, I, L); fake_relative = bind(T, "XTestFakeRelativeMotionEvent", I, P, I, I, L)
# 창이 닫히는 사이의 오류로 도우미가 꺼지지 않게 한다.
HANDLER = ctypes.CFUNCTYPE(I, P, P); ignore = HANDLER(lambda display, error: 0); X.XSetErrorHandler.argtypes = [HANDLER]; X.XSetErrorHandler.restype = P; X.XSetErrorHandler(ignore)
display = open_display(None)
if not display:
    say({"fatal": "이 컴퓨터의 화면에 연결하지 못했습니다."}); sys.exit(0)
root = root_window(display); Atspi.init(); Gdk.init([])

ROLES = {"push button": "button", "button": "button", "toggle button": "button", "entry": "edit", "text": "edit", "password text": "edit", "spin button": "edit", "check box": "checkbox", "radio button": "radiobutton", "menu": "menuitem", "menu item": "menuitem",
  "check menu item": "menuitem", "radio menu item": "menuitem", "link": "hyperlink", "combo box": "combobox", "page tab": "tab", "list item": "listitem", "table cell": "cell", "tree item": "treeitem", "slider": "slider", "label": "text", "static": "text", "heading": "text", "paragraph": "text", "document web": "document"}
NAMES = {"ctrl": "Control_L", "shift": "Shift_L", "alt": "Alt_L", "win": "Super_L", "cmd": "Super_L", "enter": "Return", "tab": "Tab", "esc": "Escape", "space": "space", "backspace": "BackSpace", "delete": "Delete", "insert": "Insert", "left": "Left", "up": "Up", "right": "Right", "down": "Down",
  "home": "Home", "end": "End", "pageup": "Prior", "pagedown": "Next", "hangul": "Hangul", "-": "minus", "=": "equal", "[": "bracketleft", "]": "bracketright", ";": "semicolon", "'": "apostrophe", ",": "comma", ".": "period", "/": "slash", "\\": "backslash", chr(96): "grave"}
boxes = []; listed = 0

def window_property(window, name):
    kind, form, count, rest, data = L(), I(), L(), L(), P()
    if get_property(display, window, intern(display, name, 0), 0, 1, 0, 0, ctypes.byref(kind), ctypes.byref(form), ctypes.byref(count), ctypes.byref(rest), ctypes.byref(data)) != 0 or not data.value: return 0
    value = ctypes.cast(data, ctypes.POINTER(L))[0] if count.value else 0; free(data); return value

def measure(window):
    parent, x, y, width, height, border, depth = L(), I(), I(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()
    return (width.value, height.value) if geometry(display, window, ctypes.byref(parent), ctypes.byref(x), ctypes.byref(y), ctypes.byref(width), ctypes.byref(height), ctypes.byref(border), ctypes.byref(depth)) else None

def front():
    window = window_property(root, b"_NET_ACTIVE_WINDOW")
    # 창 관리자가 닫힌 창의 번호를 그대로 남겨 두기도 해서 실제로 있는 창인지 본다.
    if not window or not measure(window): raise Exception("앞에 열린 창이 없습니다.")
    return window

def window_box(window):
    size = measure(window); x, y, child = I(), I(), L()
    if not size: raise Exception("창 위치를 읽지 못했습니다.")
    translate(display, window, root, 0, 0, ctypes.byref(x), ctypes.byref(y), ctypes.byref(child)); return [x.value, y.value, size[0], size[1]]

def clip(box, bounds):
    x, y = max(box[0], bounds[0]), max(box[1], bounds[1]); right, bottom = min(box[0] + box[2], bounds[0] + bounds[2]), min(box[1] + box[3], bounds[1] + bounds[3])
    return [x, y, right - x, bottom - y] if right - x >= 2 and bottom - y >= 2 else None

def frame_of(pid):
    desktop = Atspi.get_desktop(0); fallback = None
    for index in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(index)
        try:
            if app is None or app.get_process_id() != pid: continue
            for at in range(app.get_child_count()):
                frame = app.get_child_at_index(at)
                if frame is None: continue
                if frame.get_state_set().contains(Atspi.StateType.ACTIVE): return app, frame
                fallback = fallback or (app, frame)
        except Exception: continue
    return fallback or (None, None)

def listing(limit):
    global boxes, listed
    window = front(); bounds = window_box(window); pid = window_property(window, b"_NET_WM_PID"); app, frame = frame_of(pid); boxes = []; listed = window; elements = []; queue = [frame] if frame else []; until = time.time() + 3
    name = app.get_name() if app else ""
    if not name:
        try: name = open("/proc/%d/comm" % pid).read().strip()
        except Exception: pass
    while queue and len(elements) < limit and time.time() < until:
        element = queue.pop(0)
        try:
            states = element.get_state_set()
            if element is not frame and not states.contains(Atspi.StateType.SHOWING): continue
            for index in range(min(element.get_child_count(), 500)):
                child = element.get_child_at_index(index)
                if child is not None: queue.append(child)
            raw = element.get_role_name(); role = ROLES.get(raw)
            if role is None: continue
            if raw == "text" and not states.contains(Atspi.StateType.EDITABLE): role = "text"
            place = element.get_extents(Atspi.CoordType.SCREEN); visible = clip([place.x, place.y, place.width, place.height], bounds)
            label = element.get_name() or ""
            if not label and role != "text":
                for relation in element.get_relation_set() or []:
                    if relation.get_relation_type() == Atspi.RelationType.LABELLED_BY and relation.get_n_targets(): label = relation.get_target(0).get_name() or ""
                label = label or element.get_description() or ""
        except Exception: continue
        if not visible or (role == "text" and not label): continue
        boxes.append(visible); elements.append({"id": len(boxes), "role": role, "name": label[:200], "enabled": bool(states.contains(Atspi.StateType.SENSITIVE)), "action": role not in ("text", "document"), "password": raw == "password text", "box": visible})
    title = ""
    try: title = frame.get_name() if frame else ""
    except Exception: pass
    return {"window": {"id": str(window), "title": title or "", "app": name, "blocked": False, "box": bounds}, "elements": elements}

def flush(): sync(display, 0)
def pause(ms):
    until = time.time() + ms / 1000; state = ctypes.create_string_buffer(32); escape = to_keycode(display, to_keysym(b"Escape"))
    while True:
        keymap(display, state)
        if state.raw[escape // 8] & (1 << (escape % 8)): raise Exception("Esc를 눌러 멈췄습니다.")
        if time.time() >= until: return
        time.sleep(min(0.01, max(0, until - time.time())))
def held(step): return max(20, min(5000, int(step.get("hold") or 20))) / 1000
def code_of(name):
    name = name.lower(); code = to_keycode(display, to_keysym(NAMES.get(name, name.upper() if name[0] == "f" and name[1:].isdigit() else name).encode()))
    if not code: raise Exception("모르는 키입니다: " + name)
    return code

# 글자마다 키를 잠깐 바꿔 넣는다. 한글과 이모지처럼 자판에 없는 글자도 같은 방법으로 들어간다.
def spare_codes():
    low, high, width = I(), I(), I(); key_range(display, ctypes.byref(low), ctypes.byref(high)); table = get_mapping(display, low.value, high.value - low.value + 1, ctypes.byref(width))
    found = [low.value + row for row in range(high.value - low.value + 1) if not any(table[row * width.value + at] for at in range(width.value))]; free(table)
    if not found: raise Exception("글자를 넣을 빈 키가 없습니다.")
    return found[:20]
def assign(code, symbol): set_mapping(display, code, 2, (L * 2)(symbol, symbol), 1)
def type_text(text):
    codes = spare_codes()
    try:
        for start in range(0, len(text), len(codes)):
            part = text[start:start + len(codes)]
            for code, letter in zip(codes, part):
                point = ord(letter); assign(code, to_keysym(b"Return") if letter == "\n" else to_keysym(b"Tab") if letter == "\t" else point if 0x20 <= point <= 0x7E or 0xA0 <= point <= 0xFF else 0x01000000 | point)
            flush(); time.sleep(0.06)
            for code, letter in zip(codes, part):
                pause(0); fake_key(display, code, 1, 0); fake_key(display, code, 0, 0); flush(); time.sleep(0.004)
            time.sleep(0.06)
    finally:
        for code in codes: assign(code, 0)
        flush()

def run(step):
    kind = step.get("type"); pause(0)
    if kind == "wait": return pause(min(int(step.get("ms") or 100), 10000))
    if front() != listed: raise Exception("그사이 앞 창이 바뀌어 멈췄습니다. 화면을 다시 읽어야 합니다.")
    if kind in ("click", "move", "scroll"):
        point = None
        if step.get("element"):
            if step["element"] > len(boxes): raise Exception("없는 요소입니다: %s" % step["element"])
            box = boxes[step["element"] - 1]; point = (box[0] + box[2] // 2, box[1] + box[3] // 2)
        elif step.get("x") is not None and step.get("y") is not None: point = (int(step["x"]), int(step["y"]))
        if kind == "move" and step.get("dx") is not None: fake_relative(display, int(step["dx"]), int(step.get("dy") or 0), 0); return flush()
        if point: fake_motion(display, -1, point[0], point[1], 0); flush(); time.sleep(0.015)
        elif kind == "click" and not step.get("here"): raise Exception("누를 곳이 없습니다.")
        if kind == "scroll":
            amount = int(step.get("amount") or 3)
            for _ in range(min(100, abs(amount))): fake_button(display, 5 if amount > 0 else 4, 1, 0); fake_button(display, 5 if amount > 0 else 4, 0, 0)
            return flush()
        if kind == "click":
            button = 3 if step.get("button") == "right" else 1
            for _ in range(max(1, min(3, int(step.get("count") or 1)))): fake_button(display, button, 1, 0); flush(); time.sleep(held(step)); fake_button(display, button, 0, 0); flush(); time.sleep(0.03)
        return
    if kind == "key":
        codes = [code_of(name) for name in step["keys"].split(" ") if name]; down = []
        try:
            for code in codes: fake_key(display, code, 1, 0); down.append(code); flush(); time.sleep(0.005)
            time.sleep(held(step))
        finally:
            while down: fake_key(display, down.pop(), 0, 0)
            flush()
        return
    if kind == "text": return type_text(step["text"].replace("\r", ""))
    raise Exception("모르는 동작입니다: %s" % kind)

def shot(file, box, size):
    screen = Gdk.get_default_root_window(); area = box or [0, 0, screen.get_width(), screen.get_height()]
    picture = Gdk.pixbuf_get_from_window(screen, *area)
    if picture is None: raise Exception("화면을 찍지 못했습니다.")
    if box: picture.scale_simple(size[0], size[1], GdkPixbuf.InterpType.BILINEAR).savev(file, "jpeg", ["quality"], ["80"])
    else: picture.savev(file, "png", [], [])
    return {"file": file, "box": area}

def handle(request):
    if request["op"] == "list": return listing(int(request.get("limit") or 400))
    if request["op"] == "shot": return shot(request["file"], request.get("box"), request.get("size"))
    if request["op"] == "act":
        done = 0
        for step in request["steps"]: run(step); done += 1
        return {"done": done}
    raise Exception("모르는 요청입니다: %s" % request["op"])

say({"ready": True, "admin": False})
for line in sys.stdin.buffer:
    if not line.strip(): continue
    started = time.time(); number = None
    try: request = json.loads(line); number = request.get("id"); result = handle(request); say({"id": number, "ms": int((time.time() - started) * 1000), "result": result})
    except Exception as error: say({"id": number, "ms": int((time.time() - started) * 1000), "error": str(error)})
`;
