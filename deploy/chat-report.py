#!/usr/bin/env python3
# Read-only look at Falcon's chat data on the board (no changes). Run as root:
#   python3 chat-report.py [/var/lib/falcon/falcon.db]
# Shows the rooms and their auto-delete rules, how many messages each room has, the id range
# and gaps in the ids (a gap = messages that were deleted - by hand or by auto-delete).
import sqlite3, sys

db = sys.argv[1] if len(sys.argv) > 1 else "/var/lib/falcon/falcon.db"
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)

print("== Rooms (KeepCount = keep last N, KeepMinutes = delete after N minutes; empty = off)")
for row in con.execute("SELECT Id, Name, KeepCount, KeepMinutes FROM ChatRooms ORDER BY Id"):
    print("  ", row)

print("== Messages per room")
for room, count, first, last, oldest in con.execute(
        "SELECT RoomId, COUNT(*), MIN(Id), MAX(Id), MIN(TimeUtc) FROM ChatMessages GROUP BY RoomId ORDER BY RoomId"):
    print(f"   room {room}: {count} messages, ids {first}..{last}, oldest {oldest}")

ids = [r[0] for r in con.execute("SELECT Id FROM ChatMessages ORDER BY Id")]
last_id = con.execute("SELECT seq FROM sqlite_sequence WHERE name = 'ChatMessages'").fetchone()
print(f"== All rooms: {len(ids)} messages kept, highest id ever given: {last_id[0] if last_id else '?'}")
gaps, prev = [], 0
for i in ids:
    if i - prev > 1:
        gaps.append((prev + 1, i - 1))
    prev = i
missing = sum(b - a + 1 for a, b in gaps)
print(f"   ids missing (deleted): {missing}; biggest gaps: {sorted(gaps, key=lambda g: g[0] - g[1])[:8]}")
