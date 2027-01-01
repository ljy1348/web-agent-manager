package com.webagentmanager.android;

import android.accessibilityservice.AccessibilityService;
import android.graphics.Point;
import android.graphics.Rect;
import android.os.Build;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

// 접근성 트리를 읽어 AI에게 줄 글과 번호로 바꾸고, 번호가 가리키는 것을 찾아 준다(#372).
// 자리는 모두 긴 변이 1280점을 넘지 않게 줄인 값으로 주고받아, 사진에서 본 자리를 그대로 쓸 수 있게 한다.
final class PhoneScreen {
    private static final int LONG_SIDE = 1280;
    private static final int MAX_ELEMENTS = 400;
    private static final int MAX_NODES = 4_000;
    private static final int MAX_OUTSIDE = 12_000;
    private static final int MAX_TEXT = 4_000;
    private static final int MAX_PARTS = 100;
    private static final int MAX_DEPTH = 20;
    // WAM 화면의 바탕에 단 id와 페이지의 제목. id는 src/shared/phones.ts와 같아야 한다.
    private static final String WAM_PAGE_ID = "wam-page";
    private static final String WAM_TITLE = "web-agent-manager";

    private final AccessibilityService service;
    // 같은 단추는 다시 읽어도 같은 번호를 갖는다.
    private Map<AccessibilityNodeInfo, String> refs = new HashMap<>();
    private Map<String, AccessibilityNodeInfo> nodes = new HashMap<>();
    private int nextRef = 1;
    private double scale = 1;
    private Rect display = new Rect();
    private List<Rect> shown = new ArrayList<>();

    PhoneScreen(AccessibilityService service) { this.service = service; }

    // 화면 크기를 줄인 비율. 사진도 같은 비율로 줄인다.
    double scale() { return scale; }

    Rect display() { return display; }

    // 읽은 창들의 자리. 안드로이드는 대화 상자 뒤의 창을 읽게 해 주지 않으므로, 사진에서 그 바깥은 무엇인지 모른다.
    List<Rect> shown() { return shown; }

    // 지금 화면을 읽고 번호를 새로 매긴다.
    JSONObject read(Point size) throws Exception {
        display = new Rect(0, 0, size.x, size.y);
        scale = Math.min(1, (double) LONG_SIDE / Math.max(size.x, size.y));
        Map<AccessibilityNodeInfo, String> before = refs;
        refs = new HashMap<>();
        nodes = new HashMap<>();
        shown = new ArrayList<>();
        Reading reading = new Reading(before);
        JSONObject apps = new JSONObject();
        AccessibilityNodeInfo main = null;
        for (AccessibilityNodeInfo root : roots(reading)) {
            if (main == null) main = root;
            Rect window = new Rect();
            root.getBoundsInScreen(window);
            shown.add(window);
            if (service.getPackageName().equals(String.valueOf(root.getPackageName()))) reading.wam = true;
            String owner = String.valueOf(root.getPackageName());
            reading.other = owner.equals(String.valueOf(main.getPackageName())) ? null : owner;
            if (reading.other != null) apps.put(owner, appName(owner));
            reading.visit(root, 0);
        }
        String shownPackage = main == null ? "" : String.valueOf(main.getPackageName());
        // 뒤에 비치는 화면은 사진에 나오므로, 가릴 칸을 서버가 찾을 수 있게 따로 보낸다.
        List<AccessibilityWindowInfo> behind = windowsBehind();
        for (AccessibilityWindowInfo window : behind) {
            AccessibilityNodeInfo root = window.getRoot();
            if (root == null) { reading.unseen = true; continue; }
            Rect box = new Rect();
            root.getBoundsInScreen(box);
            shown.add(box);
            if (service.getPackageName().equals(String.valueOf(root.getPackageName()))) reading.wam = true;
            reading.visitBehind(root);
        }
        JSONObject screen = new JSONObject();
        screen.put("app", appName(shownPackage));
        screen.put("package", shownPackage);
        screen.put("width", (int) Math.round(size.x * scale));
        screen.put("height", (int) Math.round(size.y * scale));
        screen.put("elements", reading.elements);
        if (apps.length() > 0) screen.put("apps", apps);
        if (reading.more) screen.put("more", true);
        if (reading.behind.length() > 0) screen.put("behind", reading.behind);
        if (reading.unseen) screen.put("unseen", true);
        // 사진을 찍는 사이에 앞의 창이 바뀌었는지 볼 때만 쓴다.
        if (main != null) screen.put("window", main.getWindowId());
        // 키보드는 읽지 않지만 사진에서는 보여야 자리로 누를 수 있다.
        for (AccessibilityWindowInfo window : service.getWindows()) if (window.getType() == AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
            Rect box = new Rect();
            window.getBoundsInScreen(box);
            if (box.height() * 10 >= display.height() * 7) continue;
            shown.add(box);
        }
        if (reading.wam) screen.put("wam", true);
        return screen;
    }

    // 튕길 때 손가락이 갈 자리(시작 x, y, 끝 x, y). 화면 끝에서 시작하면 안드로이드의 뒤로 가기나 알림 창이 되므로 안쪽에서만 움직인다.
    // 겨눈 것이 좁거나 화면 끝에 있어 거의 움직이지 못하면 누르기가 되어 버리므로, 그 줄에서 화면 가운데를 가로질러 튕긴다. 줄을 옮기면 서버가 본 것과 다른 것을 튕긴다.
    static int[] flick(int x, int y, int reachX, int reachY, int dx, int dy, int width, int height, int shortest) {
        int[] line = dx == 0
            ? new int[]{near(x, width), inside(y - dy * reachY, height), near(x, width), inside(y + dy * reachY, height)}
            : new int[]{inside(x - dx * reachX, width), near(y, height), inside(x + dx * reachX, width), near(y, height)};
        if (Math.abs(line[2] - line[0]) + Math.abs(line[3] - line[1]) >= shortest) return line;
        if (dx == 0) return new int[]{line[0], height / 2 - dy * height * 3 / 10, line[2], height / 2 + dy * height * 3 / 10};
        return new int[]{width / 2 - dx * width * 3 / 10, line[1], width / 2 + dx * width * 3 / 10, line[3]};
    }

    // 손가락이 움직이는 쪽은 넉넉히, 그 옆은 가장자리만 피한다.
    private static int inside(int value, int size) { return Math.max(size / 12, Math.min(size - size / 12, value)); }

    private static int near(int value, int size) { return Math.max(size / 40, Math.min(size - size / 40, value)); }

    // 서버의 답을 받는 사이에 겨눈 것이 그대로인지. 달라졌으면 서버에 다시 묻는다. 무엇이 결제이고 금액이 얼마인지 같은 뜻은 서버가 이미 보았다.
    // 결제를 허용한 것이면(clock) 화면의 글과 값과 고른 것이 모두 그대로여야 하고, clock으로 찾은 남은 시간만 흘러도 된다.
    static boolean same(JSONObject before, JSONObject now, String clock, JSONObject... targets) {
        if (!before.optString("package").equals(now.optString("package")) || before.optBoolean("wam") != now.optBoolean("wam")) return false;
        if (!clock.isEmpty() && !written(before, clock).equals(written(now, clock))) return false;
        for (JSONObject target : targets) if (target != null && !stays(aimed(before, target), aimed(now, target))) return false;
        return true;
    }

    // 화면에 있는 글과 칸의 값, 고른 것. 남은 시간의 숫자는 뺀다.
    private static List<String> written(JSONObject screen, String clock) {
        List<String> all = new ArrayList<>();
        JSONArray elements = screen.optJSONArray("elements");
        for (int index = 0; index < elements.length(); index++) {
            JSONObject element = elements.optJSONObject(index);
            all.add(element.optString("name").replaceAll(clock, "#"));
            all.add(element.optString("value"));
            all.add(element.optString("states"));
        }
        return all;
    }

    private static JSONObject aimed(JSONObject screen, JSONObject target) {
        JSONArray elements = screen.optJSONArray("elements");
        int at = indexOf(elements, target);
        return at < 0 ? null : elements.optJSONObject(at);
    }

    // 같은 것이 같은 자리에 있는지. 시세나 남은 시간이 흐르면 이름의 숫자와 너비가 조금 달라진다. 목록이 밀려 다른 줄에 다시 쓰였으면 누르려던 점에서 벗어난다.
    private static boolean stays(JSONObject was, JSONObject is) {
        if (was == null || is == null) return was == is;
        JSONArray from = was.optJSONArray("box");
        JSONArray to = is.optJSONArray("box");
        int x = (from.optInt(0) + from.optInt(2)) / 2;
        int y = (from.optInt(1) + from.optInt(3)) / 2;
        return was.optString("ref").equals(is.optString("ref")) && was.optString("role").equals(is.optString("role")) && blank(was.optString("name")).equals(blank(is.optString("name")))
            && x >= to.optInt(0) && x < to.optInt(2) && y >= to.optInt(1) && y < to.optInt(3);
    }

    // 저절로 바뀌는 숫자를 뺀 글. 서버(phone-screen.ts의 blank)와 같다.
    private static String blank(String name) { return name.replaceAll("[\\d.,:%+\\-−▲▼]+", "#"); }

    // 번호나 자리가 가리키는 것의 차례. 자리면 그 자리의 가장 작은 단추다. 없으면 -1이다.
    private static int indexOf(JSONArray elements, JSONObject target) {
        String wanted = target.optString("ref");
        int found = -1;
        long smallest = Long.MAX_VALUE;
        for (int index = 0; index < elements.length(); index++) {
            JSONObject element = elements.optJSONObject(index);
            String ref = element.optString("ref");
            if (ref.isEmpty()) continue;
            if (!wanted.isEmpty()) { if (ref.equals(wanted)) found = index; continue; }
            JSONArray box = element.optJSONArray("box");
            double x = target.optDouble("x");
            double y = target.optDouble("y");
            long size = (long) (box.optInt(2) - box.optInt(0)) * (box.optInt(3) - box.optInt(1));
            if (x >= box.optInt(0) && x < box.optInt(2) && y >= box.optInt(1) && y < box.optInt(3) && size < smallest) { found = index; smallest = size; }
        }
        return found;
    }

    // 앞에 있는 창과, 글을 쓰는 칸과 비밀번호 칸의 자리. 사진을 찍는 사이에 옮겨졌으면 가릴 자리가 틀린다.
    static String fields(JSONObject screen) {
        StringBuilder all = new StringBuilder().append(screen.optInt("window")).append('\n');
        JSONArray elements = screen.optJSONArray("elements");
        for (int index = 0; index < elements.length(); index++) {
            JSONObject element = elements.optJSONObject(index);
            if ("edit".equals(element.optString("role")) || element.optBoolean("secret")) all.append(element.optJSONArray("box")).append('\n');
        }
        return all.toString();
    }

    // 방금 읽은 화면에서 번호가 가리키는 것. 그것이 맞는지는 서버가 이미 보았다.
    AccessibilityNodeInfo find(String ref) {
        AccessibilityNodeInfo node = nodes.get(ref);
        return node == null || !node.refresh() || !node.isVisibleToUser() ? null : node;
    }

    // 그 자리에 있는 가장 작은 단추
    AccessibilityNodeInfo at(Point point) {
        AccessibilityNodeInfo found = null;
        long smallest = Long.MAX_VALUE;
        for (AccessibilityNodeInfo node : nodes.values()) {
            Rect box = boxOf(node);
            long size = (long) box.width() * box.height();
            if (box.contains(point.x, point.y) && size < smallest && !node.isScrollable()) { found = node; smallest = size; }
        }
        return found;
    }

    // 서버가 준 자리를 휴대폰의 실제 자리로 바꾼다.
    Point toScreen(double x, double y) { return new Point((int) Math.round(x / scale), (int) Math.round(y / scale)); }

    // 화면에 보이는 부분만
    Rect boxOf(AccessibilityNodeInfo node) {
        Rect box = new Rect();
        node.getBoundsInScreen(box);
        if (!box.intersect(display)) box.setEmpty();
        return box;
    }

    // 지금 쓰는 창과 그 위에 뜬 창, 화면을 나눠 옆에 띄운 창을 읽는다. 뒤에 가려진 창의 단추는 누를 수 없고, AI가 띄운 표시와 키보드는 볼 필요가 없다.
    private List<AccessibilityNodeInfo> roots(Reading reading) {
        List<AccessibilityNodeInfo> roots = new ArrayList<>();
        AccessibilityNodeInfo active = service.getRootInActiveWindow();
        if (active != null) roots.add(active);
        int layer = Integer.MIN_VALUE;
        List<AccessibilityWindowInfo> windows = service.getWindows();
        if (active != null) for (AccessibilityWindowInfo window : windows) if (window.getId() == active.getWindowId()) layer = window.getLayer();
        for (AccessibilityWindowInfo window : windows) {
            if (window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION || window.getLayer() <= layer && !beside(window, active)) continue;
            AccessibilityNodeInfo root = window.getRoot();
            if (root == null) reading.unseen = true;
            else if (!roots.contains(root)) roots.add(root);
        }
        return roots;
    }

    // 지금 쓰는 창과 겹치지 않게 나란히 있는 창인지. 순서가 뒤여도 그 자리를 누르면 눌린다.
    private static boolean beside(AccessibilityWindowInfo window, AccessibilityNodeInfo active) {
        if (active == null || window.getId() == active.getWindowId()) return false;
        Rect other = new Rect();
        Rect front = new Rect();
        window.getBoundsInScreen(other);
        active.getBoundsInScreen(front);
        return !Rect.intersects(other, front);
    }

    // 지금 쓰는 창보다 뒤에 겹쳐 있는 앱의 창. 안드로이드는 완전히 가려진 창을 빼고 준다.
    private List<AccessibilityWindowInfo> windowsBehind() {
        List<AccessibilityWindowInfo> behind = new ArrayList<>();
        AccessibilityNodeInfo active = service.getRootInActiveWindow();
        if (active == null) return behind;
        int layer = Integer.MIN_VALUE;
        for (AccessibilityWindowInfo window : service.getWindows()) if (window.getId() == active.getWindowId()) layer = window.getLayer();
        for (AccessibilityWindowInfo window : service.getWindows()) if (window.getType() == AccessibilityWindowInfo.TYPE_APPLICATION && window.getLayer() < layer && !beside(window, active)) behind.add(window);
        return behind;
    }

    private String appName(String packageName) {
        try {
            return service.getPackageManager().getApplicationLabel(service.getPackageManager().getApplicationInfo(packageName, 0)).toString();
        } catch (Exception hidden) {
            // 안드로이드 11부터 다른 앱의 이름을 물을 수 없는 일이 있다. 패키지 이름으로 충분하다.
            return packageName;
        }
    }

    // 브라우저로 연 WAM인지. 크롬은 HTML의 id를 자원 이름으로, 페이지의 제목을 바탕의 글로 준다.
    private static boolean isWam(AccessibilityNodeInfo node) {
        String id = node.getViewIdResourceName();
        if (id != null && id.contains(WAM_PAGE_ID)) return true;
        return String.valueOf(node.getClassName()).endsWith("WebView") && WAM_TITLE.equals(text(node.getText()));
    }

    // 사용자가 다룰 수 있는 것인지. 번호는 여기에만 매긴다.
    private static boolean usable(AccessibilityNodeInfo node) {
        return node.isClickable() || node.isLongClickable() || node.isCheckable() || node.isEditable() || node.isScrollable();
    }

    private static String text(CharSequence value) { return value == null ? "" : value.toString().replaceAll("\\s+", " ").trim(); }

    private static boolean isField(AccessibilityNodeInfo node) { return node.isEditable() || node.isPassword(); }

    // 한 번에 읽을 양. 크롬은 굴려서 지나간 것도 보인다고 주므로, 화면 밖의 것은 따로 세어 지금 보이는 부분까지 닿게 한다.
    static final class Limit {
        private int inside;
        private int outside;

        boolean over(boolean isOutside) { return isOutside ? ++outside > MAX_OUTSIDE : ++inside > MAX_NODES; }
    }

    // 칸 안에 글로 넣은 이름표를 이어 붙인다. 칸의 값인 글은 뺀다.
    static String labelIn(Set<String> parts, String value) {
        List<String> labels = new ArrayList<>();
        // 카드번호처럼 값과 보이는 글의 띄어쓰기가 다를 수 있다.
        String plain = value.replaceAll("[\\s-]", "");
        for (String part : parts) if (!part.isEmpty() && !plain.contains(part.replaceAll("[\\s-]", ""))) labels.add(part);
        return String.join(" ", labels);
    }

    // 쓰는 칸의 이름. 칸의 글은 값이므로 이름으로 보지 않는다.
    private static String fieldName(AccessibilityNodeInfo node) {
        AccessibilityNodeInfo label = node.getLabeledBy();
        String said = text(node.getContentDescription());
        if (said.isEmpty() && label != null) said = text(label.getText());
        if (!said.isEmpty()) return cut(said);
        // Compose로 만든 앱은 이름표를 칸 안의 글로 둔다.
        Set<String> parts = new LinkedHashSet<>();
        collect(node, parts, 0);
        return cut(labelIn(parts, text(node.getText())));
    }

    // 안에 누르거나 쓸 것이 또 있는지
    private static boolean holdsControls(AccessibilityNodeInfo node, int depth) {
        for (int index = 0; depth <= MAX_DEPTH && index < node.getChildCount(); index++) {
            AccessibilityNodeInfo child = node.getChild(index);
            if (child != null && child.isVisibleToUser() && (usable(child) || holdsControls(child, depth + 1))) return true;
        }
        return false;
    }

    // 단추 안의 글을 모은다. 안에 다른 단추가 있으면 그것은 따로 읽는다. 다 모으지 못했으면 false다.
    private static boolean collect(AccessibilityNodeInfo node, Set<String> parts, int depth) {
        if (depth > MAX_DEPTH || parts.size() > MAX_PARTS) return node.getChildCount() == 0;
        boolean whole = true;
        for (int index = 0; index < node.getChildCount(); index++) {
            AccessibilityNodeInfo child = node.getChild(index);
            if (child == null || !child.isVisibleToUser() || usable(child)) continue;
            parts.add(text(child.getText()));
            parts.add(text(child.getContentDescription()));
            whole &= collect(child, parts, depth + 1);
        }
        return whole;
    }

    private static String cut(String value) { return value.length() > MAX_TEXT ? value.substring(0, MAX_TEXT) + " …(길어서 뒤는 뺐음)" : value; }

    private static String roleOf(AccessibilityNodeInfo node) {
        if (node.isEditable()) return "edit";
        String kind = String.valueOf(node.getClassName());
        if (kind.endsWith("RadioButton")) return "radio";
        if (kind.endsWith("CheckBox")) return "checkbox";
        if (kind.endsWith("Switch") || kind.endsWith("ToggleButton")) return "switch";
        if (kind.contains("Tab") && !kind.contains("Table") && node.isClickable()) return "tab";
        if (node.isScrollable()) return "list";
        if (node.isCheckable()) return "checkbox";
        if (node.isClickable() || node.isLongClickable()) return "button";
        return kind.endsWith("ImageView") || kind.endsWith("Image") ? "image" : "text";
    }

    // 한 번 읽는 동안 모은 것
    private final class Reading {
        final JSONArray elements = new JSONArray();
        // AI에게 보이지 않지만 사진에는 나오는 글과 칸
        final JSONArray behind = new JSONArray();
        boolean more;
        // 다 읽지 못해 가릴 칸이 더 있을 수 있다.
        boolean unseen;
        boolean wam;
        // 지금 읽는 창이 쓰고 있는 앱의 것이 아니면 그 앱
        String other;
        private final Limit limit = new Limit();
        private final Map<AccessibilityNodeInfo, String> before;

        Reading(Map<AccessibilityNodeInfo, String> before) { this.before = before; }

        // 더 읽지 않을지. 화면 안의 것을 빠뜨렸을 때만 다 보지 못한 것이다.
        private boolean over(Rect box) {
            if (!limit.over(box.isEmpty())) return false;
            if (!box.isEmpty()) unseen = true;
            return true;
        }

        // 보이는 것만 위에서부터 적는다. 단추 안의 글은 단추의 이름에 들어 있으므로 따로 적지 않는다.
        void visit(AccessibilityNodeInfo node, int depth) throws Exception {
            if (elements.length() >= MAX_ELEMENTS) { more = true; visitBehind(node); return; }
            if (!node.isVisibleToUser()) return;
            Rect box = boxOf(node);
            if (over(box)) { more = true; return; }
            if (isWam(node)) wam = true;
            boolean usable = usable(node);
            // 화면을 거의 다 감싼 누름 영역은 단추가 아니라 바탕이므로, 안의 글을 이름으로 접지 않고 따로 적는다.
            boolean folds = usable && !node.isScrollable() && !((long) box.width() * box.height() * 2 > (long) display.width() * display.height() && holdsControls(node, 0));
            Set<String> parts = new LinkedHashSet<>();
            if (!isField(node)) {
                parts.add(text(node.getText()));
                parts.add(text(node.getContentDescription()));
                // 버린 글에 묻는 말이나 칸의 이름이 있을 수 있다.
                if (folds && !collect(node, parts, 0)) { more = true; unseen = true; }
                parts.remove("");
            }
            String name = isField(node) ? fieldName(node) : cut(String.join(" ", parts));
            boolean shown = !box.isEmpty() && (usable || !name.isEmpty());
            if (shown) {
                elements.put(describe(node, usable, name, box, depth));
            }
            visitChildren(node, shown ? depth + 1 : depth, folds);
        }

        // 글과 쓰는 칸만 적는다. 값은 보내지 않는다.
        void visitBehind(AccessibilityNodeInfo node) throws Exception {
            if (!node.isVisibleToUser()) return;
            Rect box = boxOf(node);
            if (over(box)) return;
            if (isWam(node)) wam = true;
            boolean field = isField(node);
            String own = text(node.getText());
            String name = field ? fieldName(node) : cut(own.isEmpty() ? text(node.getContentDescription()) : own);
            if (!box.isEmpty() && (field || !name.isEmpty())) {
                JSONObject element = describe(node, false, name, box, 0);
                element.remove("value");
                behind.put(element);
            }
            for (int index = 0; index < node.getChildCount(); index++) {
                AccessibilityNodeInfo child = node.getChild(index);
                if (child != null) visitBehind(child);
            }
        }

        private void visitChildren(AccessibilityNodeInfo node, int depth, boolean inside) throws Exception {
            for (int index = 0; index < node.getChildCount(); index++) {
                AccessibilityNodeInfo child = node.getChild(index);
                if (child == null) continue;
                if (inside && !usable(child)) { if (child.isVisibleToUser() && !over(boxOf(child))) visitChildren(child, depth, true); }
                else visit(child, depth);
            }
        }

        private JSONObject describe(AccessibilityNodeInfo node, boolean usable, String name, Rect box, int depth) throws Exception {
            JSONObject element = new JSONObject();
            if (usable) {
                String ref = before.get(node);
                if (ref == null) ref = "e" + nextRef++;
                refs.put(node, ref);
                nodes.put(ref, node);
                element.put("ref", ref);
            }
            element.put("role", roleOf(node));
            if (other != null) element.put("package", other);
            element.put("name", name);
            if (!isField(node) && usable && !node.isClickable()) element.put("gesture", true);
            if (node.isEditable() || node.isPassword()) {
                String hint = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? text(node.getHintText()) : "";
                if (!hint.isEmpty()) element.put("hint", cut(hint));
                boolean hintShown = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && node.isShowingHintText();
                // 비밀번호 칸은 종류만 알리고 값은 휴대폰 밖으로 내보내지 않는다.
                if (node.isPassword()) element.put("secret", true);
                else if (!hintShown && node.getText() != null) element.put("value", cut(node.getText().toString()));
            }
            String id = node.getViewIdResourceName();
            // 검색창과 브라우저의 주소 줄은 쓰는 칸이 아니어도 알린다. 추천 검색어가 도는 것과 카드 정보를 넣는 사이트를 서버가 알아본다. 웹 페이지가 붙인 id에는 `:id/`가 없다.
            String shortId = id == null ? "" : id.substring(id.indexOf('/') + 1);
            if (!shortId.isEmpty() && (node.isEditable() || usable && shortId.toLowerCase(Locale.ROOT).contains("search") || id.endsWith(":id/url_bar") || id.endsWith(":id/location_bar"))) element.put("id", shortId);
            JSONArray states = new JSONArray();
            if (node.isScrollable()) states.put("scrollable");
            if (node.isCheckable()) states.put(node.isChecked() ? "checked" : "unchecked");
            if (node.isSelected()) states.put("selected");
            if (!node.isEnabled()) states.put("disabled");
            if (node.isEditable() && node.isFocused()) states.put("focused");
            if (states.length() > 0) element.put("states", states);
            element.put("box", small(box));
            element.put("depth", depth);
            return element;
        }

        private JSONArray small(Rect box) throws Exception { return new JSONArray(new int[]{small(box.left), small(box.top), small(box.right), small(box.bottom)}); }

        private int small(int value) { return (int) Math.round(value * scale); }
    }
}
