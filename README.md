# Intercom

Phone-friendly house intercom built on **LiveKit** (audio/video) and **Supabase** (message log + device registry).
Static site: no build step. Host with GitHub Pages (HTTPS is required for mic/camera access).

## Use
1. Create a LiveKit room and one access token **per device** (unique identity, same room, publish + subscribe).
2. Open the site on each phone/tablet/speaker, go to **Setup**, paste the LiveKit URL and token, name the device, choose mic/camera/speaker and what it should do.
3. **Connect**. Hold the big button to talk to every device in the room, send text messages (spoken aloud on other devices), and mute individual devices from the **House** tab.

Modes: a speaker-only device = turn off mic/camera; a baby-monitor style device = enable "Always-on mic" (and camera).

## Supabase
Run `schema.sql` once (it wipes `public` first). `config.js` holds the project URL and publishable key.
Policies are open to the anon key because there is no login, so keep the site private to your household.
