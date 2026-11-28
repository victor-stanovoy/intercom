# Intercom

A house intercom for phones, tablets and old devices. Audio and video run on LiveKit, the message log and device list on Supabase.
It is a static site with no build step. Host it with GitHub Pages (HTTPS is required for microphone and camera).

## Connect LiveKit
1. Create a free project at cloud.livekit.io.
2. Copy the server URL (`wss://...livekit.cloud`).
3. Create an API key in the project settings.
4. Make one token per device with the same room name and a different identity. Use the Token forge in the app's Guide tab, or:
   `lk token create --api-key KEY --api-secret SECRET --join --room house --identity kitchen --valid-for 8760h`
5. On each device open Setup, paste the URL and token, name the device and press Connect.

## Features
- Hold-to-talk (or latch) to everyone, or to selected devices only
- Call button with chime, vibration and a full-screen alert on the other end
- Text messages, spoken aloud on receiving devices, logged to Supabase
- House tab with live camera tiles, speaking indicators and per-device mute
- Device roles: speaker only, camera or baby monitor (open mic), full station
- Choose microphone, camera and speaker output per device
- Dot-matrix live audio scope, screen wake lock, auto reconnect, connect on launch

## Supabase
Run `schema.sql` once. It wipes the `public` schema first. `config.js` holds the project URL and publishable key.
Policies are open to that key because there is no login, so keep the site private to your household.

Talking to selected devices is enforced in the receiving apps, not by the server, so treat it as a courtesy rather than a security boundary.
