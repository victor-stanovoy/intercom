# Intercom

A house intercom for phones, tablets and old devices. Audio and video run on LiveKit, the message log and device list on Supabase.
It is a static site with no build step. Host it with GitHub Pages (HTTPS is required for microphone and camera).

## Set up (hub first)
1. Create a free project at cloud.livekit.io. Copy the server URL and create an API key.
2. On the hub device open Setup, enter the server URL, a room name, the API key and secret, then press Connect. The hub makes its own token.
3. Pair speakers with the hub (Bluetooth or Alexa) and switch them on under Hub speakers.
4. Open Pair, name a phone, and scan the QR code with its camera. The phone opens a Join screen; tap Join intercom and allow the microphone. Add it to the home screen for full screen.

The API secret stays in the hub's browser. The QR code holds only a short one-time code (valid 15 minutes, one phone); the phone exchanges it through Supabase for its own token. If Supabase is unreachable a longer self-contained code is shown instead.
Anyone who scans a code can join your intercom, so do not share the picture. Manual tokens still work (Setup, "Use a ready-made token instead").

## Features
- QR pairing: the hub signs a token per phone and shows a scannable dot-matrix code
- Header and bottom bar slide away when scrolling down and only return with the Show button
- Hold-to-talk (or latch) to everyone, or to selected devices only
- Call button with chime, vibration and a full-screen alert on the other end
- Text messages, spoken aloud on receiving devices, logged to Supabase
- House tab with live camera tiles, speaking indicators and per-device mute
- Hub mode: pair Bluetooth speakers or Alexa devices to one hub device, name each as a zone, and address a zone from any device
- Device roles: speaker only, camera or baby monitor (open mic), full station
- Choose microphone, camera and speaker output per device
- Dot-matrix live audio scope, screen wake lock, auto reconnect, connect on launch

## Supabase
Run `schema.sql` once. It wipes the `public` schema first. `config.js` holds the project URL and publishable key.
Policies are open to that key because there is no login, so keep the site private to your household.

Talking to selected devices is enforced in the receiving apps, not by the server, so treat it as a courtesy rather than a security boundary.

## Hub, Alexa and Bluetooth speakers
Web pages cannot control Alexa directly, so Alexa works as a plain Bluetooth speaker. Pair the speaker with the hub device
(Alexa: say "Alexa, pair"), open Setup, switch on Act as hub, enable each speaker and name its zone. Other devices then show
chips such as `Hub / Kitchen` under Talk to. Best on desktop Chrome or Edge (can route to several Bluetooth outputs at once);
iPhone cannot choose outputs and many phones hold only one Bluetooth speaker. Text-to-speech and chimes use the hub's default output.
