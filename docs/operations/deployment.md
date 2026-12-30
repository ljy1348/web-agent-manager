# 운영 배포와 환경 설정

소스 설치 이후의 환경변수·네트워크 판정, 계정, 재시작·배포 절차를 정리한다.

## 환경변수와 신뢰 네트워크

`.env.example`을 참고해 systemd의 `EnvironmentFile` 또는 실행 환경에 설정한다. 감시 스크립트로 운영하면 같은 값을 `data/server.env`(실행 계정 소유, `chmod 600`)에 적어 두면 서버가 시작할 때 읽는다. 이미 지정된 환경변수가 파일보다 우선한다. `WEB_AGENT_MANAGER_PROJECTS_DIR`은 GitHub 저장소의 기본 clone 경로이고, 프로젝트 등록은 관리자 전용 기능이라 기본적으로 경로 제한이 없다. 특정 디렉터리로만 제한하고 싶을 때만 `WEB_AGENT_MANAGER_ALLOWED_ROOTS`에 쉼표로 구분해 등록한다. 외부 접속 시에는 HTTPS reverse proxy를 사용하고 `WEB_AGENT_MANAGER_PUBLIC_URL`을 대표 origin과 일치시킨다. 여러 외부 Host를 함께 쓰면 프록시가 원래 프로토콜을 `X-Forwarded-Proto`로 전달해야 WebSocket Origin 검증이 같은 HTTPS 연결로 판정한다.

이전 이름으로 설치한 환경은 기존 `MYAGENT_*` 변수를 계속 읽지만 새 `WEB_AGENT_MANAGER_*` 값이 있으면 이를 우선한다. 기존 로그인 쿠키와 `.myagent-uploads` 첨부 경로도 읽기 호환하며, 새 세션·첨부·tmux·소켓·MCP 등록에는 `web-agent-manager` 이름만 사용한다.

파일 탭의 점 파일과 `.env`·`.git` 같은 민감 경로는 요청마다 접속 주소를 다시 판정해 신뢰 네트워크에서만 표시한다. 기본 대역은 loopback, RFC1918, CGNAT `100.64.0.0/10`, IPv6 ULA·link-local이며 `100.*` 전체를 허용하지 않는다. 추가 VPN 대역은 `WEB_AGENT_MANAGER_TRUSTED_NETWORKS`에 CIDR을 쉼표로 지정한다. reverse proxy를 사용할 때는 프록시 자체 주소만 `WEB_AGENT_MANAGER_TRUSTED_PROXIES`에 명시해야 전달된 클라이언트 주소를 신뢰한다. 이 값을 설정하지 않으면 프록시 뒤의 요청은 접속 주소가 항상 프록시 자신(로컬)으로 보여 외부 접속까지 내부망으로 오판정되므로, `X-Forwarded-For`·`Forwarded`·`X-Real-IP`·`CF-Connecting-IP`·`True-Client-IP` 중 하나라도 붙은 요청은 내부망으로 보지 않는다. 즉 도메인으로 들어오는 접속은 기본적으로 외부망이고, 내부망 기능은 `192.168.x.x` 같은 주소로 직접 접속할 때만 열린다.

프록시를 거친 접속은 전달 헤더(`X-Forwarded-For`, `Forwarded`, `CF-Connecting-IP` 등)로 알아보고 외부망으로 다룬다. `PUBLIC_URL`이 HTTPS인데 `TRUSTED_PROXIES`와 `TRUSTED_NETWORKS`를 모두 비워 두면, 암호화되지 않은 요청은 `http://내부IP:포트`로 직접 연 것까지 모두 외부망으로 다룬다. 전달 헤더와 Host를 지우는 터널과 구별할 근거가 없기 때문이다. 로그인과 채팅은 되고 삭제·숨김 파일처럼 내부망이 필요한 기능만 막힌다. 첫 관리자도 만들 수 없으므로 먼저 둘 중 하나를 설정한다. 프록시가 같은 서버에 있으면 `TRUSTED_NETWORKS`에 loopback(`127.0.0.0/8`, `::1`)을 적지 않는다. 전달 헤더를 지우는 프록시를 쓰면 헤더를 보내도록 바꾸거나 `WEB_AGENT_MANAGER_TRUSTED_PROXIES`를 지정한다.

`WEB_AGENT_MANAGER_TRUSTED_PROXIES` 지정은 "이 프록시를 거친 요청을 통과시킨다"는 뜻이 아니라 "이 프록시가 전달한 방문자 주소를 믿는다"는 뜻이다. 지정하면 판정 근거가 프록시 주소에서 `X-Forwarded-For`의 실제 방문자 주소로 바뀔 뿐이라, 도메인 접속은 방문자 주소가 공인 IP이므로 여전히 외부망이다. 도메인 경유로도 내부망 기능을 열려면 `WEB_AGENT_MANAGER_TRUSTED_PROXIES`(프록시 주소)와 `WEB_AGENT_MANAGER_TRUSTED_NETWORKS`(허용할 공인 IP)를 모두 지정해야 하는데, 그 공인 IP를 공유하는 모든 기기가 민감 경로에 접근하게 되고 가정용 회선은 주소가 바뀌므로 권장하지 않는다. 또한 `WEB_AGENT_MANAGER_TRUSTED_PROXIES`를 실제 프록시보다 넓게 잡으면 `X-Forwarded-For`를 위조해 내부망 판정을 얻을 수 있으므로 주소를 정확히 적는다.

## 테스트 전용 계정

읽기 전용 화면 점검만 맡길 QA 계정은 관리자 계정을 공유하지 않고 테스트 전용 scope로 만든다. 이 계정의 모든 운영 변경 API는 기본 거부되며 실제 CLI 업데이트, 채팅 입력, live 승인, 파일·Git·설정 변경은 할 수 없다. 자세한 권한표는 `docs/operations/test-only-credentials.md`에 있다.

```bash
export WEB_AGENT_MANAGER_TEST_USERNAME='qa-tester'
export WEB_AGENT_MANAGER_TEST_PASSWORD_FILE='/secure/outside-workspace/wam-test-password'
npm run tester:create
unset WEB_AGENT_MANAGER_TEST_PASSWORD_FILE
```

Codex app-server 대화형 경로도 기본 비활성이다. read-only shadow의 7일 thread/turn gate가 통과한 환경에서만 `WEB_AGENT_MANAGER_CODEX_INTERACTIVE_TRANSPORT_CANDIDATE=1`, 비어 있지 않은 `WEB_AGENT_MANAGER_CODEX_INTERACTIVE_TRANSPORT_COHORT`, `WEB_AGENT_MANAGER_CODEX_INTERACTIVE_TRANSPORT_MAX_NEW_CHATS=1`처럼 세 값을 함께 설정한다. 그러면 설정 이후의 무기록 신규 Codex 채팅만 quota까지 구조화 경로를 사용하고 기존 채팅은 TUI를 유지한다. test_only 계정은 이 설정이나 채팅 입력을 바꿀 수 없다. ACK 유실·재시작에서는 자동 재전송하지 않는다. 운영 절차와 폴백 경계는 `docs/operations/codex-app-server-shadow.md`에 있다.
## systemd 배포

새 production build를 재시작하기 전 `npm run deploy:check`와 `npm run deploy:drill`을 실행한다. check는 운영 SQLite를 read-only로 열어 무결성, 적용 예정 table/column, busy·전이 중 채팅과 검증 중 task·ACK 전 command/run, build와 supervisor 세대를 JSON으로 확인한다. drill은 read-only online snapshot을 OS 임시 0700 dataDir에 만들고 current migration을 복제본에만 적용해 integrity, foreign key, durable table 건수, 전체 schema와 임시 test_only hash 검증을 수행한 뒤 삭제한다. `running` task와 `started` command는 tmux/원장으로 재시작 뒤 유지되므로 그 자체만으로 막지 않는다. blocker가 있으면 check가 종료 코드 2로 끝나며 두 명령 모두 운영 DB·상태·process를 변경하지 않는다. `migrationRequired=true`이면 기존 서버가 새 백업 API를 아직 제공하지 않는 경우에도 workspace 밖 owner-only 0600 파일의 absolute path를 `WEB_AGENT_MANAGER_BACKUP_PASSPHRASE_FILE`에 설정하고 `npm run backup:create`를 실행한다. 이 명령은 운영 DB를 read-only로 snapshot하고 암호화 package를 만든 뒤 임시 빈 환경의 실제 복구 검증까지 통과한 package 경로만 출력한다. passphrase를 별도 보관한 뒤 blocker가 0일 때만 아래 재시작 절차를 진행한다.

1. 애플리케이션을 `/opt/web-agent-manager`에 배치하고 `web-agent-manager` 전용 Linux 사용자에게 소유권을 부여한다.
2. `/etc/web-agent-manager/web-agent-manager.env`를 root만 읽을 수 있는 권한으로 생성한다.
3. [deploy/web-agent-manager.service](../../deploy/web-agent-manager.service)를 `/etc/systemd/system/web-agent-manager.service`에 설치한다.
4. 다음 명령으로 서비스를 활성화한다.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now web-agent-manager
sudo systemctl status web-agent-manager
```

`KillMode=process`는 웹 서버 재시작 시 tmux 채팅을 유지하기 위한 설정이다. 호스트 종료 시에는 운영 정책에 따라 tmux 세션도 별도로 정리한다.

## systemd를 쓸 수 없는 환경의 자동 재시작

컨테이너처럼 PID 1이 `init` 프로세스라 `systemctl`이 동작하지 않고 cron·도커 재시작 정책도 쓸 수 없는 환경에서는
[scripts/run-server-supervised.sh](../../scripts/run-server-supervised.sh)를 tmux 세션 안에서 실행해 자동 재시작을 대신한다.

```bash
tmux new-session -d -s web-agent-manager-server -c /경로/web-agent-manager bash
tmux send-keys -t web-agent-manager-server 'bash scripts/run-server-supervised.sh' Enter
```

이 스크립트는 프로덕션 서버(`NODE_ENV=production node dist/server/src/server/index.js`)를 직접 실행하고(`npm start`의 업데이트 실행기는 거치지 않는다),
프로세스 생존과 `/health` 응답을 함께 감시한다. 프로세스가 종료되면 다시 띄우고, 프로세스는 살아 있는데 헬스가 연속 실패하면
정상 종료를 시도한 뒤 응답이 없을 때 강제 종료하고 재시작한다. 프로세스가 남아 있어도 요청에 응답하지 못하는 상태가
있을 수 있으므로 생존 여부만으로 장애를 판정하지 않는다.

동작은 환경변수로 조정한다. `WAM_RESTART_DELAY`(재시작 간격, 기본 3초), `WAM_HEALTH_INTERVAL`(헬스 확인 주기, 기본 5초),
`WAM_HEALTH_FAIL_LIMIT`(장애 판정 연속 실패 횟수, 기본 3), `WAM_STARTUP_TIMEOUT`(시작 단계 하나를 기다리는 한계, 기본 60초),
`WAM_APP_DIR`(앱 루트, 기본은 스크립트 위치의 상위 폴더), `WAM_NODE_BIN`(Node 실행 파일 절대경로, 기본은 현재 `PATH`의
`node`가 보고하는 실제 `process.execPath`), `WAM_RUN_DIR`(pid·중지 플래그·로그 위치, 기본 `data/supervisor`)를 사용한다.
자동 해석이 불가능한 환경에서만 `WAM_NODE_BIN`에 실제 실행 파일 절대경로를 명시한다.

서버는 시작하면서 지금 하는 단계를 `data/supervisor/server.startup`에 적는다. 단계가 넘어가는 동안은 전체 시간이 길어도 기다리고,
한 단계가 `WAM_STARTUP_TIMEOUT`을 넘기면 멈춘 것으로 보고 로그에 그 단계를 남긴 뒤 다시 띄운다. 단계마다 걸린 시간은 서버 로그의
`[startup]` 줄에 있다.

감시를 멈출 때는 중지 플래그를 만든 뒤 서버를 종료한다. 플래그가 없으면 모든 종료를 장애로 보고 계속 되살린다.

```bash
touch data/supervisor/server.stop
kill "$(cat data/supervisor/server.pid)"
```

컨테이너 자체가 재시작되면 이 루프도 함께 사라진다. 그 경우까지 자동 복구하려면 호스트에서 도커 재시작 정책이나
호스트 systemd로 컨테이너를 관리해야 한다.

## Slack 설정

다음 환경변수 이름만 사용한다.

- `SLACK_BOT_TOKEN`: 일반 알림용 bot token
- `SLACK_USER_TOKEN`: 사용자 명의 기능 확장용이며 일반 알림 fallback으로 사용하지 않음
- `SLACK_CHANNEL_ID`: 알림 대상 채널

값은 웹, DB, 로그에 표시하거나 저장하지 않는다. 미설정 상태에서도 Slack 외 기능은 동작한다.
