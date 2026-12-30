**English** · [Русский](../ru/features.md)

# Using Falcon

What the sections can do and where their settings are. Settings marked *per device* are kept
in that browser only (a phone and a computer usually want different ones); everything else is
on the server.

## Everywhere

- **Menu.** On a computer the "☰" button at the top left (or the `\` key) hides the menu, so
  a section gets the whole width; a dot on it shows unread chat messages. On a phone the menu
  is a drawer.
- **Themes and language** (EN / RU): in the account menu at the bottom of the menu.
  `T` switches the theme, `L` the language. 15 dark and 7 light themes: Falcon's own and some
  after well-known palettes (Gruvbox, Tokyo Night, Kanagawa, Nord, Catppuccin, Solarized...).
  `Ctrl+K` or the button next to the list opens a window with all of them: `↑ ↓` try on, `Enter`
  takes, `Esc` goes back. `Ctrl+T` opens it only in the installed app: in a tab the browser keeps it.
- **Time zone**: in the same menu, for each user, saved on the server. Without a choice everyone
  sees the time of the Falcon machine. The browser is not asked, because Tor Browser hides the
  real zone; "this device's" does follow it, for travelling without Tor. All times, days, charts
  and calendars use the chosen zone.
- **Keyboard.** `?` shows every shortcut, `1`–`9` open sections (`Alt+1`–`9` even while
  typing), `/` jumps to the first input field.
- **Installable app.** In Edge or Chrome over HTTPS: "Install as an app" in the account menu, or
  browser menu → "Install Falcon" (on a phone: "Add to phone"). The device needs the Falcon
  certificate installed. It opens without the browser frame and can receive notifications
  when it is closed. Not in Tor Browser.
- **Unread messages** also show in the tab title: `(3) FALCON :: CHAT`, `(@2)` when someone
  mentioned you.

## Guest chat on the login page

Off by default; an admin opens it in USERS → SERVER. The login then is a strip on top of the page
and under it is a chat for everyone: a nickname, text, no login or password. It is separate from the
inside: an API of its own (`/api/guest`) and a file of its own (`guest-chat.json` in the data
folder); it never touches the database, users, rooms or files, and a guest's mark opens nothing.

- Text only: no files, pictures or links. The last 300 messages, for up to 30 days; the page
  shows the last 100.
- The mark after a nickname (`~Anna#5d097e`) belongs to one browser: anyone can take a nickname, not
  the mark.
- Against floods (over Tor everybody has the same address, so addresses are not what is counted):
  each browser gets 5 messages in a row, then one every 3 seconds; before its first message a browser
  solves a small task by itself, harder the more new guests there are; above 60 messages a minute
  those who write little go first. Guests of more than a day have a share of their own.
- Admins see the messages in USERS → SERVER and delete them one by one or all at once; BAN
  deletes everything a guest wrote and blocks that browser. "Open the
  page" shows the chat without leaving Falcon; there an admin writes as a guest too.
- Inside it is the GUEST tab of CHAT, next to the rooms. It is not a room: it works only with
  `/api/guest`, has no files, voice messages, links or mentions, and you write under a guest nickname,
  not your login. It has no unread marks or notifications.

## Chat

- **Rooms.** The room tabs, "+", "● N" and ⚙ sit in the top bar of the page (next to `~/chat`;
  on a phone next to ☰), so the messages get the whole height. MAIN and PRIVATE are open to
  every chat user. "+" creates a closed room: only its
  members see its messages, files and music. Its owner and moderators invite and remove people.
- **Messages.** Reply, edit, copy, delete: tap or click a message, or use the keyboard (`↑ ↓`
  to pick a message, then `R` reply, `E` edit, `C` copy, `Del` delete). `↑` in an empty box
  edits your last message. Moderators (a right given in USERS) delete other people's messages,
  but never an admin's. On a phone, swipe a message to the right to answer it (as in Telegram):
  "↩" appears, a short buzz says it is far enough, let go - the reply is ready. MATRIX too.
- **Formatting.** ` ```code``` ` blocks with highlighting and a COPY button, `` `code` ``,
  `||spoiler||`, `**bold**`, `__italic__`, `~~strike~~`. Links become clickable; `@name`
  mentions a user (in the colour they picked).
- **Attachments.** "+" next to the input, drag and drop, or paste. Up to 4 GB per file,
  uploads resume after a dropped connection. Photos, videos and text files show in the chat.
- **Videos** play in Falcon's own player: position, speed 0.5×–2×, volume, full screen (button,
  double click or double tap). Keys while the video has the focus: Space or `K` play / pause,
  `←` `→` 5 s, `F` full screen, `M` mute. The same one in MATRIX and FILES.
- **Your place in the chat** is kept while photos load, when a picture is closed, the phone is
  turned or the connection comes back; it follows new messages only when you are at the bottom.
- **Voice messages.** The microphone button: a short press starts recording, holding records
  while held. Needs HTTPS (or .onion); otherwise the phone's own recorder app is offered, and
  the server makes its big files small (needs ffmpeg: [configuration](configuration.md#voice-message-compression-optional)).
  When a voice message ends, the next one in the room plays by itself (by default only
  others' messages, yours are skipped).
- **Pictures** open over the page: zoom with the wheel, pinch, double click / tap, `+` `-`
  `0` `1`; drag when zoomed; `← →` and swipes go through the pictures of the room; `Esc`, the
  phone's Back or a click next to the picture close it. Ctrl / middle click still opens a new tab.
- **Auto-delete rules** per room: keep only the last N messages and/or delete messages older
  than a given time. Open rooms: admins and moderators set them; closed rooms: also the owner.
- **Day lines and calendar.** "Today", "Yesterday", "Mon, 15 November" where a new day starts;
  the current day stays at the top while scrolling. A click on it opens a calendar of the
  days with messages; picking one jumps there.

### Who is online

The "● N" button in the top bar lists everyone with chat access:

- **Detected**: online while Falcon is open and in use (any section, also over Tor), away
  when the tab is hidden or untouched for 5 minutes, offline about a minute after the page is
  closed. Offline people show "last seen …".
- **Set by hand**: online for 10 minutes … 1 day (then back to detected; "+10 min" extends
  it), away, do not disturb, invisible (others see you as offline).

### Notifications (per device)

Chat settings (⚙) → NOTIFICATIONS:

- **Per room**: every message, only `@me` and replies to my messages, or nothing.
- **When**: only when I am not looking at that room, or always.
- **Sound**: pi-lip, marimba, bubbles, glass, string, bells or none, a separate sound for
  `@me` / replies, volume. Made by the browser, so it also works in Tor Browser. Browsers
  allow sound only after one click on the page.
- **System notifications**: in normal browsers and installed apps over HTTPS. A device that
  switches them on subscribes to push: the server sends notifications through the browser
  maker's push service (encrypted for the device), so they arrive also when Falcon is closed.
  What they show: sender and text, only the sender, or nothing. **CHECK** sends a test. Tor
  Browser has no system notifications.
- **Do not disturb** (your status) silences everything. Logging out stops this device's
  pushes; a password reset by the admin stops all of that user's pushes.

### Chat settings (⚙)

| Tab | What |
|---|---|
| ROOM | members of a closed room (invite, remove, rename, leave, delete), auto-delete rules |
| NOTIFICATIONS | see above (per device) |
| DISPLAY | photos / videos load automatically or on tap; message width (whole, ~120, ~90, ~70 characters); time format (21:05, 21:05:33, 17.11 21:05); day lines on / off; highlight under the mouse on / off (all per device) |
| VOICE | recording quality (16-48 kbit/s or the browser's default); compressing recordings from other apps (16-48 kbit/s or off); when a voice message ends: play the next one skipping mine / play the next one, mine too / stop (all per device) |
| FORMATTING | the formatting cheat sheet |

"?" in the box explains the current tab.

## Music

Every music file sent to the chat (in the rooms you see), as one playlist with tags and
covers. The player keeps playing in other sections; its bar sits under the top bar.
Keys everywhere: `K` play / pause, `,` `.` back / forward 10 s, `[` `]` previous / next,
`-` `=` volume, `M` mute; speed 0.5×–2× in the bar.
The speed is for the one recording it was picked on (voice messages and videos too): when that
ends or another one starts, it is 1× again.

## Files

Personal folder (only you) and a shared folder (everyone with FILES). Resumable uploads up to
4 GB, pictures and videos open in the viewer. The uploader (or, in the shared folder, an admin)
deletes files.

## Charger (Anker Prime 250W)

The Anker Prime Charger 250W (A2345) over Bluetooth, locally: no Anker cloud. Off by default
(`Falcon:Modules:Charger = true`, Linux with Bluetooth). Live power, voltage and current of the
six ports (C1–C4, A1, A2), and the total out of 250 W; below them HISTORY (next section).
DASHBOARD shows a CHARGER tile.

The first connection must be confirmed on the charger: the page says when and counts down;
press the knob. Missed it? Press CONNECT and try again. Falcon keeps its client token, so this
happens once. While Falcon is connected the Anker app reaches the charger over Wi-Fi only
(one Bluetooth client at a time). 
- **Switch**: every port on or off (C1–C4 one by one; A1 and A2 only together, the charger
  switches the USB-A pair as one). It shows the position the charger reports, so "switched
  off" and "free" (nothing plugged in) are told apart. Falcon's log notes who switched what.
- **Settings** under the ports: tabs TIMER, SCHEDULE, WHEN CHARGED, CHARGING MODE and SCREEN. The
  first three list every port, a click on the open tab folds it, the page remembers the tab.
- **TIMER**, a port switches off after 30 minutes, 1, 2, 4 hours or your own time
  (up to 24 hours). The charger itself counts down, also when Falcon is off.
- **SCHEDULE** (CHANGE opens a port's): a time to switch the port on and a time to switch it off, each on
  chosen weekdays, or once when no day is chosen. The charger keeps it and carries it out
  itself, by its own clock, which it gets from Falcon (the time zone of the Falcon
  machine, also for users who have chosen another one).
- **WHEN CHARGED**: NOTHING, TELL ME (a notification) or SWITCH OFF (and a
  notification). Charged = the port gave real power for at least 2 minutes and then less than
  2 W for 5 minutes; both numbers can be changed (a laptop that is in use draws more). It
  happens once per plugging in, and only while Falcon is connected to the charger. The
  notification goes to whoever chose it, on the devices with system notifications on (⚙ in
  CHAT), so it needs CHAT and push; switching off works without them.
- **CHARGING MODE**: AI POWER (the charger shares the power itself), PRIORITY (one or two of
  C1–C4 are served first, marked ★), TWO LAPTOPS or LOW CURRENT. A change takes effect with
  APPLY, because all ports lose power for about 8 seconds. Limits per port (the fifth mode)
  can only be set in the Anker app. Also here: maximum compatibility, device names on the
  charger's screen.
- **SCREEN**: brightness, when the screen goes off, the clock (three built-in themes,
  12 / 24 hours, the hours it is shown), the direction of the knob.
- **Device**: the model or the maker of what is plugged into C1–C4, if the device tells it over
  USB-C (hover for its numbers). Many say nothing.
- A command the charger does not confirm within 12 seconds is reported in the KERNEL_LOG.
- **Warnings**: overheating and port faults reported by the charger.

## History of measurements (CHARGER and AIR_MONITOR)

Both sections keep their measurements for good and show them as HISTORY: by day, week or month
(the charger by hour too), with arrows to go back and NOW to return.

- **Pick what to show**: the total and each port of the charger; CO2, PM2.5, PM10, temperature
  and humidity of the air. Every unit has its own chart. The page remembers the choice.
- **Calendar**: the fuller the color, the more energy the charger gave that day (Wh), or the
  higher the average CO2. A click on a day opens it.
- **Chart**: move over it for the exact values, click to zoom in (month or week → day → hour).
  From the keyboard: arrow keys move the cursor (with Shift 10 points), Enter zooms in.
  A break in the line = nothing was measured (Falcon off, no connection).
- **Table** under it: average, maximum and energy (air: minimum) of the period shown.

The charger is recorded every 10 seconds while something charges and every 5 minutes while
idle; the air every 5 minutes. Everything is in `history.db` in the data folder: about 18 MB a
year of ordinary use, about 105 MB if the charger worked without a single pause. Nothing is
ever deleted by itself.

## Matrix (in development)

A client for your own Matrix homeserver (Continuwuity, Synapse...), in Falcon's look. Off by
default: switch it on with `Falcon:Modules:Matrix = true` and tick MATRIX for the people who
may use it ([configuration](configuration.md#matrix)).

- **Sign in** with your Matrix account (name or full `@name:server` and password) on this
  Falcon's Matrix server or, when the admin allows it (`Matrix:AllowOtherServers`), on any other
  one (matrix.org, a friend's): type it into the server field. This browser becomes one more
  device of the account; the session stays until SIGN OUT.
- **Layout** like Discord: rooms on the left (🔒 = encrypted, last message, unread count) with
  your user bar and ⚙ at their foot, the room on the right. On a phone: one screen at a time.
- **Rooms**: invites (tap to join), messages, older messages, sending.
- **New room or direct chat**: `+` next to ROOMS - a name and people to invite
  (`@name:server`); no name and one person = a direct chat (Element lists it as one).
  Encrypted by default (cannot be switched off later). In a room: INVITE and LEAVE in its head.
- **Tap a message**: REPLY (the next message, file or voice message answers it: "↳ <who> text"
  above it, tapping that jumps there), REACT (👍 ❤️ 😂 …; reactions show under the message as
  "👍 2", tapping one adds or takes back yours), EDIT (your own text; ↑ in an empty input edits
  the last one), COPY, DELETE (your own, or anyone's if your power level in the room allows it;
  asks again). Edited messages show "(edited)", deleted ones "message deleted" - the same in Element.
- **Notifications**: new messages of others make the same sound and system notification as CHAT
  (its ⚙ settings), also while another section is open - MATRIX keeps running once it was opened.
  Clicking a notification opens that room. Only while Falcon is open: Falcon's server cannot
  read encrypted Matrix messages, so there is no push for them.
- **Encryption** happens in the browser with Matrix's own crypto (Rust, WebAssembly): Falcon and
  the homeserver only pass encrypted messages on.
- **⚙ → SECURITY**: enter the account's recovery key (or security phrase) once per browser. The
  device signs itself (verified, like in Element) and the keys of older messages come from the
  key backup, so the history becomes readable. The key is used for that and never stored.
- **Pictures, videos, files** are shown in the room; encrypted rooms keep them encrypted on the
  server too, they are decrypted here (a changed file is refused). Small pictures and videos
  load by themselves, bigger ones and everything over Tor after a tap; a picture opens in the
  viewer. Files: ⬇ saves. SVG, HTML and other types that could run code are only downloaded.
- **Sending files**: `+`, pasting a picture into the input, or dropping files onto the room
  (up to `Matrix:MaxUploadMB`). In encrypted rooms the file is encrypted before it leaves.
- **Voice messages**: 🎙 records (Enter = send, Esc = cancel); Element shows them as voice
  messages. Voice messages of others play in Falcon's player. Edge and Chrome record WebM, which
  Element on phones may not play, so Falcon converts the recording to Ogg/Opus first (with
  ffmpeg, as for chat voice messages; nothing is kept). Without ffmpeg it goes as recorded.
- Works the same at home and over Falcon's `.onion`: Falcon passes the requests on to the
  homeserver, which needs no public address. The first visit over Tor loads ~3 MB (the crypto).
- **Matrix traffic through Tor** (USERS → MATRIX): the browser only ever talks to Falcon. Falcon
  reaches its own Matrix server on the same machine or in the home network directly - that never
  leaves the house; with "Through Tor" on, everything else (matrix.org, a friend's server, an
  `.onion`) goes through Tor, DNS lookups included. A Matrix server given as `.onion` is always
  reached through Tor.

Coming next: calls.

## Users (admins)

Create accounts (there is no public sign-up), reset passwords, tick which sections each user
may open and give extra rights: chat moderator, and seeing RESOURCE_MONITOR on the dashboard
(admins always see it; without the right the dashboard shows only QUICK_ACTIONS and the log).
On Linux the same from the console: `sudo falcon users`, `sudo falcon passwd NAME` (also when
the administrator password is forgotten), `sudo falcon useradd NAME`. Access changes apply
within a minute, also to open pages.

**SERVER** (on the same page): switches for the whole server, kept in `server-settings.json` in
the data folder.

- **Guest chat** on the login page on / off (off by default), its messages and deleting them:
  [see above](#guest-chat-on-the-login-page).
- **Push notifications** on / off. Off: the server never contacts Google, Microsoft, Mozilla
  or Apple and forgets every device subscription; open Falcon pages still play sounds and show
  notifications (chat settings then say "push is switched off on the server"). On again:
  devices with system notifications on subscribe anew on their next visit.

**MATRIX** (on the same page, when the MATRIX section is on): where MATRIX traffic goes - the own
Matrix server's address and name, whether signing in on other servers is allowed, and "Through
Tor" with Tor's address (`socks5://127.0.0.1:9050`). A line below says in words what goes directly
and what through Tor; CHECK tries the own server and Tor. Changes apply at once (no restart) and
are kept in `matrix-settings.json` in the data folder; empty fields use the settings file's values
([configuration](configuration.md#matrix)). These settings decide where everyone's Matrix sign-in
goes, so: saving asks for the admin's own Falcon password again (wrong ones count towards the
login lock); Tor may only be on this machine (`127.0.0.1` / `localhost` / `::1`); `http://` is
accepted only for this machine, the home network or an `.onion` (anything else must be
`https://`); every change goes to the server log with who made it and from which address.

## Dashboard

- **QUICK_ACTIONS**: the LED strip and the air sensor at a glance, and buttons to every section.
- **RESOURCE_MONITOR** (every 5 s, paused in a background tab; admins and users with the
  "DASHBOARD: RESOURCE_MONITOR" right, see USERS; "?" in its corner explains the rows):
  - **CPU**: how busy all cores together were over the last seconds, in %.
  - **LOAD** (Linux): how many tasks wanted a core, on average over 1 / 5 / 15 minutes. Compare
    it with the number of cores: `1.00` on 4 cores is a quarter of the machine; up to the
    number of cores is fine, above it tasks wait.
  - **TEMP** (Linux boards): the CPU temperature.
  - **MEM**: memory used by the whole system; **FALCON**: by Falcon itself.
  - **DISK**: the disk that keeps uploaded files (FILES, chat), used and free.
  - Rows a system cannot tell (LOAD and TEMP on Windows) are left out.
- **KERNEL_LOG**: what happened on this page (connections, errors).
