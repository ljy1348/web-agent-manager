#!/usr/bin/env bash
# 프로덕션 서버를 감시하다가 죽으면 자동으로 다시 띄우는 supervisor 루프.
# 이 실행 환경은 PID 1이 docker-init인 컨테이너라 systemd(deploy/web-agent-manager.service)의
# Restart=on-failure도, cron @reboot도, 도커 재시작 정책도 쓸 수 없어 tmux pane 안의 이 루프가 그 역할을 대신한다.
set -u

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${WAM_APP_DIR:-$(cd -- "$SCRIPT_DIR/.." && pwd)}"
# npm/npx/Volta shim 대신 실제 Node 실행 파일을 직접 쓴다. shim PID만 추적하면 종료 뒤 실제 서버가
# 고아로 남을 수 있으므로, override가 없을 때 현재 node가 보고하는 process.execPath를 기본값으로 쓴다.
NODE_BIN="${WAM_NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  NODE_COMMAND="$(command -v node || true)"
  if [ -n "$NODE_COMMAND" ] && [ -x "$NODE_COMMAND" ]; then
    NODE_BIN="$("$NODE_COMMAND" -p 'process.execPath' 2>/dev/null || true)"
    if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then NODE_BIN="$NODE_COMMAND"; fi
  fi
fi
ENTRY="$APP_DIR/dist/server/src/server/index.js"
RUN_DIR="${WAM_RUN_DIR:-$APP_DIR/data/supervisor}"
PID_FILE="$RUN_DIR/server.pid"
STOP_FLAG="$RUN_DIR/server.stop"
LOG_FILE="$RUN_DIR/server.log"
# 서버가 시작하면서 지금 하는 단계를 적는 파일(#205). 새 단계가 적히면 시작 중으로 보고 다시 기다린다.
STARTUP_FILE="$RUN_DIR/server.startup"
RESTART_DELAY="${WAM_RESTART_DELAY:-3}"
HEALTH_INTERVAL="${WAM_HEALTH_INTERVAL:-5}"
HEALTH_FAIL_LIMIT="${WAM_HEALTH_FAIL_LIMIT:-3}"
# 연결은 받는데 답이 늦으면 바쁜 것일 수 있다. 이 시간(초) 동안 한 번도 답하지 못해야 멈춘 것으로 본다(#356).
BUSY_TIMEOUT="${WAM_BUSY_TIMEOUT:-120}"
# 시작 단계 하나가 이 시간 넘게 끝나지 않으면 멈춘 것으로 본다. 단계를 적지 않는 예전 서버는 시작 전체에 적용한다.
STARTUP_TIMEOUT="${WAM_STARTUP_TIMEOUT:-60}"
# 이 크기를 넘으면 뒤쪽 10분의 1만 server.log.1에 남기고 비운다(#345). 전체 기록은 data/logs에 날짜별로 있다.
LOG_MAX_BYTES="${WAM_SUPERVISOR_LOG_MAX_BYTES:-52428800}"

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  printf '실행 가능한 Node를 찾지 못했다. WAM_NODE_BIN에 절대경로를 지정하세요.\n' >&2
  exit 1
fi

# 서버 설정은 process.cwd()를 rootDir로 삼아 데이터·프로젝트 경로를 계산하므로 반드시 앱 폴더에서 실행한다.
cd "$APP_DIR" || exit 1
mkdir -p "$RUN_DIR"

export NODE_ENV=production
export WEB_AGENT_MANAGER_HOST="${WEB_AGENT_MANAGER_HOST:-0.0.0.0}"
export WEB_AGENT_MANAGER_PORT="${WEB_AGENT_MANAGER_PORT:-14003}"
export WAM_STARTUP_FILE="$STARTUP_FILE"

log() { printf '%s [supervisor] %s\n' "$(date -Is)" "$1" | tee -a "$LOG_FILE"; }

# 커진 로그를 줄인다. tee가 덧붙이기로 열고 있어, 파일을 옮기지 않고 비우면 서버를 켠 채로도 이어서 쓴다.
trim_log() {
  local size
  size="$(wc -c < "$LOG_FILE" 2>/dev/null)" || return 0
  [ "${size:-0}" -gt "$LOG_MAX_BYTES" ] 2>/dev/null || return 0
  tail -c "$((LOG_MAX_BYTES / 10))" "$LOG_FILE" > "$LOG_FILE.1" && : > "$LOG_FILE" && log "커진 로그를 비웠다. 최근 내용: $LOG_FILE.1"
}

# 비로그인 셸(docker exec 등)에서는 PATH에 Volta가 빠져 시스템 Node(구버전)가 잡힐 수 있다.
# 그대로 띄우면 의존성 버전 검사로 즉시 죽고 재시작만 반복하므로, 루프 진입 전에 원인을 남기고 끝낸다.
REQUIRED_NODE_MAJOR="${WAM_REQUIRED_NODE_MAJOR:-22}"
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt "$REQUIRED_NODE_MAJOR" ] 2>/dev/null || [ -z "$NODE_MAJOR" ]; then
  log "Node $REQUIRED_NODE_MAJOR 이상이 필요한데 $NODE_BIN 은 v$("$NODE_BIN" -v 2>/dev/null | tr -d v)이다. PATH에 Volta를 넣거나 WAM_NODE_BIN을 지정하세요."
  exit 1
fi

# 프로세스 생존만으로는 부족하다. 서버가 SIGTERM을 받으면 server.close() 콜백이 열린 WebSocket 때문에
# 끝나지 않아, 리스너만 닫힌 채 프로세스가 매달리는 상태가 실제로 발생한다(서비스는 죽었는데 PID는 살아있음).
# 그래서 헬스 응답을 살아있음의 기준으로 삼는다. 0은 정상, 1은 연결을 거절하거나 오류를 답함, 나머지는 답이 늦거나 연결이 끊기거나 확인용 Node를 실행하지 못해 살아 있는지 모름이다. curl은 설치 의존성이 아니라서, 이미 쓰는 Node로 친다.
health_ok() {
  "$NODE_BIN" -e 'const p=process.env.WEB_AGENT_MANAGER_PORT||"14003";const r=require("http").get({hostname:"127.0.0.1",port:p,path:"/health",timeout:3000},s=>{s.resume();process.exit(s.statusCode>=200&&s.statusCode<400?0:1)});r.on("error",e=>process.exit(e.code==="ECONNREFUSED"?1:2));r.on("timeout",()=>process.exit(2));'
}

# 서버가 앞서 본 것과 다른 시작 단계로 넘어갔는지 본다. 넘어갔으면 그 단계를 기억하고 0을 돌려준다.
startup_moved() {
  local current
  current="$(cat "$STARTUP_FILE" 2>/dev/null)" || return 1
  [ -n "$current" ] && [ "$current" != "$step" ] || return 1
  step="$current"
}

# 종료를 기다리다 grace 시간이 지나면 SIGKILL로 확실히 정리한다(위의 hang 때문에 SIGTERM만으로는 부족하다).
stop_child() {
  local pid="$1" waited=0
  kill "$pid" 2>/dev/null || true
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 10 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    log "정상 종료가 끝나지 않아 강제 종료한다 pid=$pid"
    kill -9 "$pid" 2>/dev/null || true
  fi
}

if [ ! -f "$ENTRY" ]; then
  log "빌드 산출물이 없다: $ENTRY (npm run build 필요)"
  exit 1
fi

# 지난 중지 요청이 남아 새 기동을 곧바로 끝내버리지 않도록 시작 시 플래그를 지운다.
if [ -f "$STOP_FLAG" ]; then
  rm -f "$STOP_FLAG"
  log "이전 중지 플래그를 정리했다."
fi

# 루프 자체가 종료 신호를 받으면 감시 중인 서버도 같이 정리한다(고아 프로세스 방지).
child=""
terminate() {
  log "종료 신호를 받아 서버를 정리한다."
  if [ -n "$child" ] && kill -0 "$child" 2>/dev/null; then
    stop_child "$child"
    wait "$child" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
  exit 0
}
trap terminate INT TERM

log "감시 시작 host=$WEB_AGENT_MANAGER_HOST port=$WEB_AGENT_MANAGER_PORT entry=$ENTRY"
log "중지하려면: touch $STOP_FLAG 후 서버 프로세스 종료"

while true; do
  # 지난 실행의 단계를 새 서버의 것으로 읽지 않게 지운다.
  rm -f "$STARTUP_FILE"
  step=""
  # 서버 로그를 pane과 파일에 함께 남기되, $!가 tee가 아닌 node의 PID가 되도록 프로세스 치환을 쓴다.
  "$NODE_BIN" "$ENTRY" > >(tee -a "$LOG_FILE") 2>&1 &
  child=$!
  echo "$child" > "$PID_FILE"
  log "서버 시작 pid=$child"

  # 프로세스 생존과 헬스 응답을 함께 감시한다. 기동 중에는 시작 단계마다 STARTUP_TIMEOUT까지 기다려 주고,
  # 한 번이라도 정상 응답한 뒤에는 연속 실패가 한계를 넘을 때 죽은 것으로 판정해 정리한다.
  serving=0
  fails=0
  waited=0
  busy_since=""
  while kill -0 "$child" 2>/dev/null; do
    trim_log
    health_ok
    health=$?
    if [ "$health" -eq 0 ]; then
      if [ "$serving" -eq 0 ]; then
        serving=1
        log "헬스 응답 확인 pid=$child"
      fi
      fails=0
      busy_since=""
    elif startup_moved; then
      # 아직 시작하는 중이다. 오래 걸려도 단계가 넘어가는 동안은 끄지 않는다.
      waited=0
      fails=0
    elif [ "$serving" -eq 1 ] && [ "$health" -ne 1 ]; then
      fails=0
      if [ -z "$busy_since" ]; then
        busy_since="$SECONDS"
        log "응답이 늦다. ${BUSY_TIMEOUT}초까지 기다린다 pid=$child"
      elif [ "$((SECONDS - busy_since))" -ge "$BUSY_TIMEOUT" ]; then
        log "${BUSY_TIMEOUT}초 동안 답하지 않아 정리 후 재시작한다 pid=$child"
        stop_child "$child"
        break
      fi
    elif [ "$serving" -eq 1 ]; then
      fails=$((fails + 1))
      if [ "$fails" -ge "$HEALTH_FAIL_LIMIT" ]; then
        log "헬스 응답이 ${fails}회 연속 실패해 정리 후 재시작한다 pid=$child"
        stop_child "$child"
        break
      fi
    else
      waited=$((waited + HEALTH_INTERVAL))
      if [ "$waited" -ge "$STARTUP_TIMEOUT" ]; then
        log "${STARTUP_TIMEOUT}초 안에 헬스가 열리지 않아 정리 후 재시작한다 pid=$child${step:+ 멈춘 단계=$step}"
        stop_child "$child"
        break
      fi
    fi
    sleep "$HEALTH_INTERVAL"
  done

  wait "$child" 2>/dev/null
  status=$?
  child=""
  rm -f "$PID_FILE"
  log "서버 종료 exit=$status"

  # 되살리기를 멈추는 유일한 신호는 중지 플래그다. 플래그 없이 죽은 것은 크래시나 외부 종료로 보고 다시 띄운다.
  if [ -f "$STOP_FLAG" ]; then
    log "중지 플래그를 확인해 재시작하지 않고 감시를 끝낸다."
    exit 0
  fi

  log "${RESTART_DELAY}초 뒤 재시작한다."
  sleep "$RESTART_DELAY"
done
