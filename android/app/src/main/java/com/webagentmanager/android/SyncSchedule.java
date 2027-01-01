package com.webagentmanager.android;

import java.util.Objects;

// 서버에 이 기기를 알리는 일 하나가 어떻게 끝났는지 기억해 언제 다시 할지 정한다(#379). 시각은 부르는 쪽이 넘긴다.
// 끝낸 일은 로그인이 바뀌거나 오래 지나기 전에는 되풀이하지 않고, 실패한 일만 점점 간격을 늘려 다시 한다.
final class SyncSchedule {
    static final long FRESH_MS = 30 * 60_000L;
    static final long FIRST_RETRY_MS = 15_000L;
    // 답이 끝내 오지 않은 시도는 이만큼 뒤에 실패로 본다.
    static final long ATTEMPT_LIMIT_MS = 2 * 60_000L;
    private boolean started;
    private boolean running;
    private int failures;
    private String cookies;
    private long changedAt;
    private int attempt;

    // 지금 해야 하면 시작한 것으로 적고 이번 시도의 번호를, 아니면 0을 돌려준다.
    int start(String nextCookies, long now) {
        boolean sameLogin = started && Objects.equals(cookies, nextCookies);
        if (sameLogin && dueIn(now) > 0) return 0;
        if (!sameLogin) failures = 0;
        else if (running) failures += 1;
        started = true;
        running = true;
        cookies = nextCookies;
        changedAt = now;
        return ++attempt;
    }

    // 시도의 결과를 적는다. 끝난 줄 알았던 일이 뒤늦게 실패해도 다시 하게 된다.
    // 앞선 시도의 늦은 답이 지금 시도의 결과를 덮지 않게, 마지막에 시작한 시도의 것만 받는다.
    void finish(int from, boolean ok, long now) {
        if (from != attempt) return;
        running = false;
        failures = ok ? 0 : failures + 1;
        changedAt = now;
    }

    // 새 문서를 열었을 때 처음부터 다시 확인하게 한다.
    void reset() {
        started = false;
        failures = 0;
    }

    // 다음에 할 때까지 남은 시간
    long dueIn(long now) {
        long wait = running ? ATTEMPT_LIMIT_MS : failures > 0 ? Math.min(FIRST_RETRY_MS << Math.min(failures - 1, 10), FRESH_MS) : FRESH_MS;
        return Math.max(0, changedAt + wait - now);
    }

    // 끝내지 못해 스스로 다시 해야 하는지
    boolean unfinished() { return started && (running || failures > 0); }

    // 앞서 실패해 다시 하는 중인지
    boolean retrying() { return failures > 0; }

    // 알리는 일이 끝났을 때 부른다. 할 일이 없는 것도 끝난 것이다.
    interface Done { void done(boolean ok); }
}
