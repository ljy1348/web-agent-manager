#!/usr/bin/env bash
# 서로 다른 공유기 뒤에 있는 두 컴퓨터를 네트워크 격리 공간으로 흉내 내 직접 연결을 확인한다(#167). 관리자 권한이 필요하다.
# 사용: sudo -E scripts/check-direct-nat.sh <cone|symmetric>
#   cone: 흔한 가정용 공유기. 직접 이어져야 한다.  symmetric: 상대마다 포트가 바뀌는 공유기. 포기하고 알려야 한다.
set -euo pipefail
kind=${1:-cone}
prefix="wamnat$$"
work=$(mktemp -d)
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  for name in wan nat-main nat-pc main pc; do ip netns del "$prefix-$name" 2>/dev/null || true; done
  rm -rf "$work"
}
trap cleanup EXIT
in_ns() { ip netns exec "$prefix-$1" "${@:2}"; }

for name in wan nat-main nat-pc main pc; do ip netns add "$prefix-$name"; in_ns "$name" ip link set lo up; done
in_ns wan ip link add br0 type bridge
in_ns wan ip addr add 203.0.113.10/24 dev br0
in_ns wan ip link set br0 up
number=1
for side in main pc; do
  # 바깥쪽: 공유기와 인터넷
  ip link add "w$number$$" netns "$prefix-nat-$side" type veth peer name "port$number" netns "$prefix-wan"
  in_ns wan ip link set "port$number" master br0 up
  in_ns "nat-$side" ip addr add "203.0.113.$number/24" dev "w$number$$"
  in_ns "nat-$side" ip link set "w$number$$" up
  # 안쪽: 공유기와 컴퓨터
  ip link add lan netns "$prefix-nat-$side" type veth peer name eth0 netns "$prefix-$side"
  in_ns "nat-$side" ip addr add "10.$number.0.1/24" dev lan
  in_ns "nat-$side" ip link set lan up
  in_ns "$side" ip addr add "10.$number.0.2/24" dev eth0
  in_ns "$side" ip link set eth0 up
  in_ns "$side" ip route add default via "10.$number.0.1"
  in_ns "nat-$side" sysctl -qw net.ipv4.ip_forward=1
  random=(); [ "$kind" = symmetric ] && random=(--random-fully)
  in_ns "nat-$side" iptables -t nat -A POSTROUTING -o "w$number$$" -j MASQUERADE "${random[@]}"
  # 밖에서 먼저 들어오는 것은 막는다.
  in_ns "nat-$side" iptables -P FORWARD DROP
  in_ns "nat-$side" iptables -A FORWARD -i lan -j ACCEPT
  in_ns "nat-$side" iptables -A FORWARD -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  # 공유기 자신에게 온 신호도 버린다. 받아 두면 리눅스가 그 포트를 쓰는 중으로 기록해, 안에서 나가는 연결의 포트가 바뀐다.
  in_ns "nat-$side" iptables -A INPUT -i "w$number$$" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  number=$((number + 1))
done
# 두 컴퓨터는 서로의 안쪽 주소에 닿지 못해야 한다. 닿으면 시험이 의미가 없다.
if in_ns pc ping -c 1 -W 1 10.1.0.2 >/dev/null 2>&1; then echo "격리되지 않았습니다"; exit 1; fi

in_ns wan npx tsx scripts/check-direct-nat.ts stun "$work" & pids+=($!)
for _ in $(seq 100); do [ -f "$work/stun-ready" ] && break; sleep 0.1; done
in_ns main npx tsx scripts/check-direct-nat.ts main "$work" stun:203.0.113.10:3478 & pids+=($!); main=$!
in_ns pc npx tsx scripts/check-direct-nat.ts pc "$work" stun:203.0.113.10:3478 & pids+=($!)
wait "$main" || true
for _ in $(seq 50); do [ -f "$work/result-pc" ] && break; sleep 0.1; done
for name in offer answer; do echo "$name 주소 종류: $(grep -oE 'typ [a-z]+' "$work/$name" 2>/dev/null | sort | uniq -c | tr '\n' ' ')"; done
echo "공유기 종류 $kind / 메인: $(cat "$work/result-main" 2>/dev/null || echo 없음) / PC: $(cat "$work/result-pc" 2>/dev/null || echo 없음) / 경로: $(cat "$work/via-main" 2>/dev/null || echo 없음)"
if [ "$kind" = cone ]; then
  cmp "$work/hash" "$work/received"
  grep -qE 'srflx|prflx' "$work/via-main"
else
  [ ! -f "$work/received" ]
  grep -q '실패' "$work/result-main"
fi
echo "확인 완료"
