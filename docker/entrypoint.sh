#!/bin/sh
set -eu

# 영속 볼륨의 최상위 디렉터리만 서비스 계정이 쓸 수 있게 준비한다.
mkdir -p /data /workspace /home/wam
chown wam:wam /data /workspace /home/wam

# Antigravity CLI는 처음 켤 때만 받는다. 서버가 켜지는 것을 막지 않게 뒤에서 받고, 실패해도 서버는 켠다(#285).
if [ "${WEB_AGENT_MANAGER_INSTALL_ANTIGRAVITY:-1}" != "0" ]; then
  gosu wam web-agent-manager-install-antigravity &
fi

exec gosu wam "$@"
