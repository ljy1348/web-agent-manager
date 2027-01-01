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
import java.util.Map;
import java.util.Set;

// 접근성 트리를 읽어 AI에게 줄 글과 번호로 바꾸고, 번호가 가리키는 것을 찾아 준다(#372).
// 자리는 모두 긴 변이 1280점을 넘지 않게 줄인 값으로 주고받아, 사진에서 본 자리를 그대로 쓸 수 있게 한다.
final class PhoneScreen {
    private static final int LONG_SIDE = 1280;
    private static final int MAX_ELEMENTS = 400;
    private static final int MAX_NODES = 4_000;
    private static final int MAX_NAME = 300;
    private static final int MAX_VALUE = 2_000;

    private final AccessibilityService service;
    // 같은 단추는 다시 읽어도 같은 번호를 갖는다.
    private Map<AccessibilityNodeInfo, String> refs = new HashMap<>();
    private Map<String, AccessibilityNodeInfo> nodes = new HashMap<>();
    private int nextRef = 1;
    private String shownPackage = "";
    private double scale = 1;
    private Rect display = new Rect();

    PhoneScreen(AccessibilityService service) { this.service = service; }

    // 화면 크기를 줄인 비율. 사진도 같은 비율로 줄인다.
    double scale() { return scale; }

    Rect display() { return display; }

    // 지금 화면을 읽고 번호를 새로 매긴다.
    JSONObject read(Point size) throws Exception {
        display = new Rect(0, 0, size.x, size.y);
        scale = Math.min(1, (double) LONG_SIDE / Math.max(size.x, size.y));
        Map<AccessibilityNodeInfo, String> before = refs;
        refs = new HashMap<>();
        nodes = new HashMap<>();
        Reading reading = new Reading(before);
        AccessibilityNodeInfo main = null;
        for (AccessibilityNodeInfo root : roots()) {
            if (main == null) main = root;
            reading.visit(root, 0);
        }
        shownPackage = main == null ? "" : String.valueOf(main.getPackageName());
        JSONObject screen = new JSONObject();
        screen.put("app", appName(shownPackage));
        screen.put("package", shownPackage);
        screen.put("width", (int) Math.round(size.x * scale));
        screen.put("height", (int) Math.round(size.y * scale));
        screen.put("elements", reading.elements);
        if (reading.more) screen.put("more", true);
        return screen;
    }

    // 읽은 뒤에 다른 앱으로 바뀌었는지
    boolean sameApp() {
        List<AccessibilityNodeInfo> roots = roots();
        return !roots.isEmpty() && shownPackage.equals(String.valueOf(roots.get(0).getPackageName()));
    }

    String shownPackage() { return shownPackage; }

    // 번호가 가리키는 것이 읽을 때 그대로 화면에 있으면 준다. 이름이 바뀌었으면 다른 것으로 본다.
    AccessibilityNodeInfo find(String ref, String name) {
        AccessibilityNodeInfo node = nodes.get(ref);
        if (node == null || !node.refresh() || !node.isVisibleToUser()) return null;
        return nameOf(node).equals(name) ? node : null;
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

    // 지금 쓰는 창과 그 위에 뜬 창만 읽는다. 뒤에 가려진 창의 단추는 누를 수 없고, AI가 띄운 표시와 키보드는 볼 필요가 없다.
    private List<AccessibilityNodeInfo> roots() {
        List<AccessibilityNodeInfo> roots = new ArrayList<>();
        AccessibilityNodeInfo active = service.getRootInActiveWindow();
        if (active != null) roots.add(active);
        int layer = Integer.MIN_VALUE;
        List<AccessibilityWindowInfo> windows = service.getWindows();
        if (active != null) for (AccessibilityWindowInfo window : windows) if (window.getId() == active.getWindowId()) layer = window.getLayer();
        for (AccessibilityWindowInfo window : windows) {
            if (window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION || window.getLayer() <= layer) continue;
            AccessibilityNodeInfo root = window.getRoot();
            if (root != null && !roots.contains(root)) roots.add(root);
        }
        return roots;
    }

    private String appName(String packageName) {
        try {
            return service.getPackageManager().getApplicationLabel(service.getPackageManager().getApplicationInfo(packageName, 0)).toString();
        } catch (Exception hidden) {
            // 안드로이드 11부터 다른 앱의 이름을 물을 수 없는 일이 있다. 패키지 이름으로 충분하다.
            return packageName;
        }
    }

    // 사용자가 다룰 수 있는 것인지. 번호는 여기에만 매긴다.
    private static boolean usable(AccessibilityNodeInfo node) {
        return node.isClickable() || node.isLongClickable() || node.isCheckable() || node.isEditable() || node.isScrollable();
    }

    private static String text(CharSequence value) { return value == null ? "" : value.toString().replaceAll("\\s+", " ").trim(); }

    // 단추의 이름. 안에 든 글을 이어 붙인다. 쓰는 칸의 글은 값이므로 이름으로 보지 않는다.
    static String nameOf(AccessibilityNodeInfo node) {
        if (node.isEditable() || node.isPassword()) {
            AccessibilityNodeInfo label = node.getLabeledBy();
            String said = text(node.getContentDescription());
            return cut(said.isEmpty() && label != null ? text(label.getText()) : said, MAX_NAME);
        }
        Set<String> parts = new LinkedHashSet<>();
        parts.add(text(node.getText()));
        parts.add(text(node.getContentDescription()));
        if (usable(node) && !node.isScrollable()) collect(node, parts, 0);
        parts.remove("");
        return cut(String.join(" ", parts), MAX_NAME);
    }

    // 단추 안의 글을 모은다. 안에 다른 단추가 있으면 그것은 따로 읽는다.
    private static void collect(AccessibilityNodeInfo node, Set<String> parts, int depth) {
        if (depth > 8 || parts.size() > 20) return;
        for (int index = 0; index < node.getChildCount(); index++) {
            AccessibilityNodeInfo child = node.getChild(index);
            if (child == null || !child.isVisibleToUser() || usable(child)) continue;
            parts.add(text(child.getText()));
            parts.add(text(child.getContentDescription()));
            collect(child, parts, depth + 1);
        }
    }

    private static String cut(String value, int size) { return value.length() > size ? value.substring(0, size) : value; }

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
        boolean more;
        private int visited;
        private final Map<AccessibilityNodeInfo, String> before;

        Reading(Map<AccessibilityNodeInfo, String> before) { this.before = before; }

        // 보이는 것만 위에서부터 적는다. 단추 안의 글은 단추의 이름에 들어 있으므로 따로 적지 않는다.
        void visit(AccessibilityNodeInfo node, int depth) throws Exception {
            if (++visited > MAX_NODES || elements.length() >= MAX_ELEMENTS) { more = true; return; }
            if (!node.isVisibleToUser()) return;
            boolean usable = usable(node);
            Rect box = boxOf(node);
            String name = nameOf(node);
            boolean shown = !box.isEmpty() && (usable || !name.isEmpty());
            if (shown) elements.put(describe(node, usable, name, box, depth));
            visitChildren(node, shown ? depth + 1 : depth, usable && !node.isScrollable());
        }

        private void visitChildren(AccessibilityNodeInfo node, int depth, boolean inside) throws Exception {
            for (int index = 0; index < node.getChildCount(); index++) {
                AccessibilityNodeInfo child = node.getChild(index);
                if (child == null) continue;
                if (inside && !usable(child)) { if (child.isVisibleToUser() && ++visited <= MAX_NODES) visitChildren(child, depth, true); }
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
            element.put("name", name);
            if (node.isEditable() || node.isPassword()) {
                String hint = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? text(node.getHintText()) : "";
                if (!hint.isEmpty()) element.put("hint", cut(hint, MAX_NAME));
                boolean hintShown = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && node.isShowingHintText();
                // 비밀번호 칸은 종류만 알리고 값은 휴대폰 밖으로 내보내지 않는다.
                if (node.isPassword()) element.put("secret", true);
                else if (!hintShown && node.getText() != null) element.put("value", cut(node.getText().toString(), MAX_VALUE));
            }
            String id = node.getViewIdResourceName();
            if (id != null && node.isEditable()) element.put("id", id.substring(id.indexOf('/') + 1));
            JSONArray states = new JSONArray();
            if (node.isScrollable()) states.put("scrollable");
            if (node.isCheckable()) states.put(node.isChecked() ? "checked" : "unchecked");
            if (node.isSelected()) states.put("selected");
            if (!node.isEnabled()) states.put("disabled");
            if (node.isEditable() && node.isFocused()) states.put("focused");
            if (states.length() > 0) element.put("states", states);
            element.put("box", new JSONArray(new int[]{small(box.left), small(box.top), small(box.right), small(box.bottom)}));
            element.put("depth", depth);
            return element;
        }

        private int small(int value) { return (int) Math.round(value * scale); }
    }
}
