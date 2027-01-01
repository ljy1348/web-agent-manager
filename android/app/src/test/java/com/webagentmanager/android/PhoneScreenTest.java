package com.webagentmanager.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.Set;

// 서버의 답을 받는 사이에 화면이 그대로인지 보는 규칙(#372). 틀리면 허용한 것과 다른 것을 누르거나 끝내 누르지 못한다.
public final class PhoneScreenTest {
    // 서버가 주는 값(phone-screen.ts의 CLOCK)
    private static final String CLOCK = "\\d+(?:\\s?:\\s?\\d{2})+|\\d+\\s*(?:분|分钟?|min(?:ute)?s?\\b)(?:\\s*\\d+\\s*(?:초|秒|s(?:ec(?:ond)?s?)?\\b))?|\\d+\\s*(?:초|秒|s(?:ec(?:ond)?s?)?\\b)";

    private static JSONObject element(String ref, String role, String name, int top) throws Exception {
        return new JSONObject().put("ref", ref).put("role", role).put("name", name).put("box", new JSONArray(new int[]{0, top, 100, top + 100}));
    }

    private static JSONObject screen(JSONObject... elements) throws Exception { return new JSONObject().put("package", "shop").put("elements", new JSONArray(elements)); }

    private static JSONObject ref(String ref) throws Exception { return new JSONObject().put("ref", ref); }

    @Test
    public void anotherButtonIsNotTheSame() throws Exception {
        JSONObject before = screen(element("e1", "button", "담기", 0));
        assertTrue(PhoneScreen.same(before, screen(element("e1", "button", "담기", 0), element("e2", "text", "광고", 100)), "", ref("e1")));
        assertTrue(PhoneScreen.same(before, screen(element("e1", "button", "담기", 0)), "", new JSONObject().put("x", 5).put("y", 5)));
        assertFalse(PhoneScreen.same(before, screen(element("e1", "button", "결제하기", 0)), "", ref("e1")));
        assertFalse(PhoneScreen.same(before, screen(element("e2", "button", "담기", 0)), "", new JSONObject().put("x", 5).put("y", 5)));
        assertFalse(PhoneScreen.same(before, screen(element("e1", "button", "담기", 0)).put("package", "bank"), "", ref("e1")));
        assertFalse(PhoneScreen.same(before, screen(element("e1", "button", "담기", 0)).put("wam", true), "", ref("e1")));
    }

    // 결제를 허용한 것이면 금액, 칸의 값, 고른 결제 수단까지 그대로여야 한다.
    @Test
    public void everythingAllowedMustStay() throws Exception {
        JSONObject pay = element("e1", "button", "결제하기", 0);
        JSONObject count = element("e2", "edit", "", 100).put("value", "3");
        JSONObject total = element("e3", "text", "합계 12,000원", 200);
        JSONObject card = element("e4", "radio", "카드", 300);
        JSONObject before = screen(pay, count, total, card);
        assertTrue(PhoneScreen.same(before, screen(pay, count, total, card), CLOCK, ref("e1")));
        assertFalse(PhoneScreen.same(before, screen(pay, count, element("e3", "text", "합계 99,000원", 200), card), CLOCK, ref("e1")));
        assertFalse(PhoneScreen.same(before, screen(pay, element("e2", "edit", "", 100).put("value", "30"), total, card), CLOCK, ref("e1")));
        assertFalse(PhoneScreen.same(before, screen(pay, count, total, element("e4", "radio", "카드", 300).put("states", new JSONArray(new String[]{"checked"}))), CLOCK, ref("e1")));
        assertFalse(PhoneScreen.same(before, screen(pay, count, total, card, element("", "text", "배송비 3,000원", 400)), CLOCK, ref("e1")));
    }

    // 시세와 남은 시간은 누르는 사이에도 흐른다(#372).
    @Test
    public void numbersInTheNameMayChange() throws Exception {
        JSONObject before = screen(element("e1", "button", "비트코인 145,230,000 +1.25%", 0));
        assertTrue(PhoneScreen.same(before, screen(element("e1", "button", "비트코인 145,229,000 -0.10%", 0)), "", ref("e1")));
        assertTrue(PhoneScreen.same(before, screen(element("e1", "button", "비트코인 145,229,000 -0.10%", 0)), "", new JSONObject().put("x", 5).put("y", 5)));
        assertFalse(PhoneScreen.same(before, screen(element("e1", "button", "이더리움 5,230,000 +1.25%", 0)), "", ref("e1")));
    }

    // 목록이 밀려 같은 이름의 단추가 다른 줄로 옮겨졌으면 다시 묻는다.
    @Test
    public void movedAwayIsNotTheSame() throws Exception {
        JSONObject before = screen(element("e1", "button", "담기", 0));
        assertTrue(PhoneScreen.same(before, screen(element("e1", "button", "담기", 20)), "", ref("e1")));
        assertFalse(PhoneScreen.same(before, screen(element("e1", "button", "담기", 300)), "", ref("e1")));
    }

    // 허용한 결제 화면에서 흘러도 되는 것은 남은 시간뿐이다.
    @Test
    public void onlyTheClockMayRunWhilePaying() throws Exception {
        JSONObject pay = element("e1", "button", "결제하기", 0);
        JSONObject before = screen(pay, element("", "text", "남은 시간 04:59", 100), element("", "text", "합계 12,000원", 200));
        assertTrue(PhoneScreen.same(before, screen(pay, element("", "text", "남은 시간 04:58", 100), element("", "text", "합계 12,000원", 200)), CLOCK, ref("e1")));
        assertFalse(PhoneScreen.same(before, screen(pay, element("", "text", "남은 시간 04:58", 100), element("", "text", "합계 99,000원", 200)), CLOCK, ref("e1")));
        for (String[] left : new String[][]{{"Reserved for 45 seconds", "Reserved for 44 seconds"}, {"残り2分5秒", "残り2分4秒"}, {"剩余 3分钟", "剩余 2分钟"}}) assertTrue(PhoneScreen.same(screen(pay, element("", "text", left[0], 100)), screen(pay, element("", "text", left[1], 100)), CLOCK, ref("e1")));
    }

    // 화면 맨 아래의 단추를 겨눠 튕겨도 누르기가 되지 않는다.
    @Test
    public void flickNeverBecomesTap() {
        for (int[] way : new int[][]{{0, -1}, {0, 1}, {-1, 0}, {1, 0}}) {
            for (int y : new int[]{5, 1200, 2242, 2395}) {
                int[] line = PhoneScreen.flick(540, y, 300, 44, way[0], way[1], 1080, 2400, 144);
                assertTrue(Math.abs(line[2] - line[0]) + Math.abs(line[3] - line[1]) >= 144);
                assertEquals(way[0], Integer.signum(line[2] - line[0]));
                assertEquals(way[1], Integer.signum(line[3] - line[1]));
                // 옆으로 튕기면 그 줄에서 움직인다.
                if (way[0] != 0) assertTrue(Math.abs(line[1] - y) <= 60 && line[1] == line[3]);
            }
        }
    }

    // 긴 웹 화면에서 지나간 것이 많아도 지금 보이는 부분을 읽는다.
    @Test
    public void passedNodesDoNotUseUpTheLimit() {
        PhoneScreen.Limit limit = new PhoneScreen.Limit();
        for (int index = 0; index < 10_000; index++) assertFalse(limit.over(true));
        for (int index = 0; index < 4_000; index++) assertFalse(limit.over(false));
        assertTrue(limit.over(false));
    }

    @Test
    public void labelInsideFieldIsItsName() {
        Set<String> parts = new LinkedHashSet<>(Arrays.asList("", "카드번호", "1234 5678"));
        assertEquals("카드번호", PhoneScreen.labelIn(parts, "1234 5678"));
        assertEquals("카드번호", PhoneScreen.labelIn(parts, "12345678"));
        assertEquals("", PhoneScreen.labelIn(new LinkedHashSet<>(Arrays.asList("첫 줄", "둘째 줄")), "첫 줄 둘째 줄"));
    }

    @Test
    public void movedFieldsAreNoticed() throws Exception {
        assertEquals(PhoneScreen.fields(screen(element("e1", "edit", "", 0))), PhoneScreen.fields(screen(element("e1", "edit", "", 0), element("e2", "button", "x", 50))));
        assertNotEquals(PhoneScreen.fields(screen(element("e1", "edit", "", 0))), PhoneScreen.fields(screen(element("e1", "edit", "", 10))));
    }

    // 사진을 찍는 사이에 다른 창이 앞에 왔으면 다시 찍는다.
    @Test
    public void 앞에_있는_창이_바뀌면_칸의_자리도_다르다() throws Exception {
        JSONObject ok = element("e2", "button", "확인", 0);
        assertNotEquals(PhoneScreen.fields(screen(ok).put("window", 1)), PhoneScreen.fields(screen(ok).put("window", 2)));
        assertEquals(PhoneScreen.fields(screen(ok).put("window", 1)), PhoneScreen.fields(screen(ok).put("window", 1)));
    }
}
