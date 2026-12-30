#!/usr/bin/env bash
# 실기기 시험에 쓸 안드로이드 에뮬레이터를 창 없이 켜고 끈다(#371). 만들어 둔 가상 휴대폰은 읽기 전용으로 써서 내용이 바뀌지 않는다.
# 사용: scripts/android-emulator.sh start [가상 휴대폰 이름] | app <APK> <WAM 주소> | stop
# 포트를 따로 정해 사용자가 켠 에뮬레이터와 섞이지 않게 한다.
set -euo pipefail
sdk=${ANDROID_HOME:-$HOME/Library/Android/sdk}; port=${ANDROID_EMULATOR_TEST_PORT:-5590}; serial=emulator-$port; package=com.webagentmanager.android
adb() { "$sdk/platform-tools/adb" -s "$serial" "$@"; }

case ${1:-} in
  start)
    if [ "$(adb get-state 2>/dev/null || true)" != device ]; then
      name=${2:-$("$sdk/emulator/emulator" -list-avds | grep -v ' ' | head -1)}; [ -n "$name" ] || { echo "가상 휴대폰이 없습니다. Android Studio에서 하나 만들어 주세요." >&2; exit 1; }
      nohup "$sdk/emulator/emulator" -avd "$name" -port "$port" -read-only -no-window -no-audio -no-snapshot -no-boot-anim -cores 4 -memory 4096 > "${TMPDIR:-/tmp}/wam-emulator.log" 2>&1 < /dev/null &
    fi
    # 정식 크롬은 디버그할 앱으로 정해야 시험 도구가 준 실행 인자를 읽는다. 알림을 미리 허락해 화면을 덮는 안내창을 막는다.
    for _ in $(seq "${ANDROID_BOOT_WAIT:-120}"); do [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && { adb shell "am set-debug-app --persistent com.android.chrome; pm grant com.android.chrome android.permission.POST_NOTIFICATIONS"; echo "켜짐 $serial"; exit 0; }; sleep 1; done
    echo "에뮬레이터가 켜지지 않았습니다. ${TMPDIR:-/tmp}/wam-emulator.log를 확인하세요." >&2; exit 1 ;;
  app)
    # 개발용 APK를 깔고, 처음 켤 때 묻는 서버 주소를 미리 넣는다.
    adb install -r -g "$2" > /dev/null
    printf '<?xml version="1.0" encoding="utf-8" standalone="yes" ?>\n<map><string name="base_url">%s</string></map>\n' "${3%/}" | adb shell "run-as $package sh -c 'mkdir -p shared_prefs && cat > shared_prefs/web_agent_manager_settings.xml'"
    adb shell am start -W -n "$package/.MainActivity" | grep -E "Status|Error" ;;
  stop) adb emu kill > /dev/null 2>&1 || true; echo "끔" ;;
  *) echo "사용: $0 start [가상 휴대폰 이름] | app <APK> <WAM 주소> | stop" >&2; exit 2 ;;
esac
