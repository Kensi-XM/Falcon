#!/bin/bash
# Read-only health check of Falcon on the board (run as root): warnings in the journal,
# memory/CPU, and how fast the site answers through Tor (the board's own Tor client ->
# Falcon's onion address -> full Tor circuit, like a visitor).
#   ssh falcon 'bash -s' < deploy/health-report.sh

echo "== Falcon: state, memory, restarts"
systemctl show falcon -p ActiveState -p NRestarts -p MemoryCurrent -p ActiveEnterTimestamp | sed 's/^/   /'
ps -o pid,rss,pcpu,etime,cmd -C Falcon | sed 's/^/   /'

echo "== Warnings and errors in the last 24 h (failed logins left out)"
journalctl -u falcon --since "-24h" -p warning --no-pager -o cat | grep -v -E "Failed login|Locked login" | cut -c1-200 | sort | uniq -c | sort -rn | head -15

echo "== cloudflared / tor problems in the last 24 h"
journalctl -u cloudflared -u tor@default --since "-24h" -p warning --no-pager -o cat | cut -c1-160 | sort | uniq -c | sort -rn | head -8

onion=$(cat /var/lib/tor/falcon/hostname 2>/dev/null)
if [ -n "$onion" ]; then
  echo "== Through Tor ($onion), 3 tries each: connect / first byte / total, size"
  page=$(curl -s --socks5-hostname 127.0.0.1:9050 --max-time 60 "http://$onion/login.html")
  script=$(echo "$page" | grep -o 'src="/js/[^"]*"' | head -1 | cut -d'"' -f2)
  css=$(echo "$page" | grep -o 'href="/css/[^"]*"' | head -1 | cut -d'"' -f2)
  for path in /login.html "$script" "$css" /api/auth/me; do
    [ -z "$path" ] && continue
    for _ in 1 2 3; do
      curl -s -o /dev/null --socks5-hostname 127.0.0.1:9050 --max-time 60 -H 'Accept-Encoding: br, gzip' \
        -w "   $path  %{http_code}  connect %{time_connect}s  first byte %{time_starttransfer}s  total %{time_total}s  %{size_download} B\n" \
        "http://$onion$path"
    done
  done
fi

echo "== Disk"
df -h / /var/lib/falcon | sed 's/^/   /'
