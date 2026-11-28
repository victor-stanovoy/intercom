'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ico = n => `<svg><use href="#i-${n}"/></svg>`;
const CFG = window.INTERCOM_CONFIG || {};

const store = {
  get(k, d){ try{ const v = localStorage.getItem('ic_' + k); return v === null ? d : JSON.parse(v); }catch{ return d; } },
  set(k, v){ try{ localStorage.setItem('ic_' + k, JSON.stringify(v)); }catch{} }
};

const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uDec = t => { t = t.replace(/-/g, '+').replace(/_/g, '/'); while(t.length % 4) t += '='; return Uint8Array.from(atob(t), c => c.charCodeAt(0)); };
const utf8 = s => new TextEncoder().encode(s);
function slug(t){ return String(t || 'device').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'device'; }

// opened from a pairing QR code: #c=<short code> (fetched from Supabase) or #p=<base64url json> (long fallback)
let pairedAs = '', pairCode = '';
function storePair(d){
  store.set('lkUrl', d.u); store.set('lkToken', d.t); store.set('devName', d.n || ''); store.set('lkRoom', d.r || '');
  store.set('lkKey', ''); store.set('lkSecret', ''); store.set('optAuto', true); store.set('optHub', false);
  if(d.s){ store.set('sbUrl', d.s[0]); store.set('sbKey', d.s[1]); }
}
(function(){
  const c = location.hash.match(/^#c=([a-z0-9]{10,32})/);
  const m = location.hash.match(/^#p=([\w-]+)/);
  if(!c && !m) return;
  try{
    if(c) pairCode = c[1];
    else{
      const d = JSON.parse(new TextDecoder().decode(b64uDec(m[1])));
      if(!d.u || !d.t) return;
      storePair(d); pairedAs = d.n || 'this phone';
    }
    history.replaceState(null, '', location.pathname + location.search);
  }catch{}
})();

let LK = null;                       // LiveKit client lib (loaded from CDN)
let room = null, sb = null, sbChan = null, heartbeat = null, wakeLock = null;
let deviceId = store.get('deviceId', null);
if(!deviceId){ deviceId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()); store.set('deviceId', deviceId); }

const muted = new Set();             // identities muted on this device
const addressed = {};                // sender identity -> 'all' | [identities] while they talk
const targets = new Set();           // identities I am addressing
const audioEls = new Map();          // identity -> [{el, track, zone}]
const audioTracks = new Map();       // identity -> remote audio track
const zoneAddr = {};                 // sender identity -> zone names addressed on this hub
let talking = false;
let duck = false, duckTimer = null;  // true while someone is talking to this device: the microphone is let go (no phone call mode, no feedback)
const rxTalk = new Set();            // identities currently addressing this device by push-to-talk
let rxLevel = false;                 // someone audible is speaking (also covers open-mic devices)
let outDevs = [];                    // audio outputs available right now: [{deviceId, label}]
let mountedSig = '';                 // which outputs the playing audio was built for

/* ---------------- tabs ---------------- */
function showTab(n){
  document.querySelectorAll('nav button').forEach(x => x.classList.toggle('active', x.dataset.tab === n));
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + n));
  setUi(false); window.scrollTo(0, 0);
}
document.querySelectorAll('nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
document.querySelectorAll('[data-goto]').forEach(b => b.onclick = () => showTab(b.dataset.goto));

/* ---------------- settings persistence ---------------- */
const textFields = {lkUrl:'', lkRoom:'', lkKey:'', lkSecret:'', lkToken:'', devName:'', devRoom:'', sbUrl:CFG.supabaseUrl || '', sbKey:CFG.supabaseKey || '', tfRoom:'house'};
for(const [id, def] of Object.entries(textFields)) $(id).value = store.get(id, def);
for(const id of ['optMic','optCam','optPlay','optTts','optChime','optOpen','optWake','optAuto','optHub','latch']) $(id).checked = store.get(id, $(id).checked);
for(const id of [...Object.keys(textFields)]) $(id).addEventListener('change', () => store.set(id, $(id).value.trim()));
for(const id of ['optMic','optCam','optPlay','optTts','optChime','optOpen','optWake','optAuto','optHub','latch']) $(id).addEventListener('change', () => {
  store.set(id, $(id).checked);
  if(id === 'optPlay') applyAllAudio();
  if(id === 'optHub'){ remountAll(); pushMeta(); }
  if((id === 'optHub' || id === 'optOpen') && room){ updateHint(); syncMic(); }
});
const setStatus = (t, bad) => {
  for(const id of ['status', 'talkStatus']){ const el = $(id); el.textContent = t || ''; el.style.color = bad ? 'var(--red)' : ''; }
  if(!$('join').hidden && t){ $('joinMsg').textContent = t; $('joinMsg').style.color = bad ? 'var(--red)' : ''; if(bad){ $('joinBtn').textContent = 'Try again'; $('joinBtn').hidden = false; } }
};

/* ---------------- hardware ---------------- */
async function loadDevices(ask){
  if(ask){
    try{ const s = await navigator.mediaDevices.getUserMedia({audio:true, video:$('optCam').checked}); s.getTracks().forEach(t => t.stop()); }
    catch(e){ setStatus('Permission: ' + e.message, true); }
  }
  let list = [];
  try{ list = await navigator.mediaDevices.enumerateDevices(); }catch{}
  const fill = (sel, kind, key) => {
    const el = $(sel), saved = store.get(key, '');
    el.innerHTML = '<option value="">Default</option>' + list.filter(d => d.kind === kind && d.deviceId).map(d => `<option value="${esc(d.deviceId)}">${esc(d.label || kind)}</option>`).join('');
    el.value = saved; if(el.value !== saved) el.value = '';
    // the output is routed by this app (see mountAudio), so LiveKit is only told about microphone and camera changes
    el.onchange = () => { store.set(key, el.value); if(room && kind !== 'audiooutput') room.switchActiveDevice(kind, el.value || 'default').catch(e => setStatus('Device: ' + e.message, true)); if(kind === 'audiooutput') applyAllSinks(); };
  };
  fill('selMic', 'audioinput', 'selMic'); fill('selCam', 'videoinput', 'selCam'); fill('selSpk', 'audiooutput', 'selSpk');
  if(!list.some(d => d.kind === 'audiooutput')) $('selSpk').innerHTML = '<option value="">Default (browser cannot switch output)</option>';
  outDevs = list.filter(d => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications').map(d => ({deviceId:d.deviceId, label:d.label || ''}));
  renderZones();
}
// Bluetooth speakers and headsets connect and drop at any time: rebuild the outputs when the device list changes
async function refreshOutputs(force){
  await loadDevices(false);
  if(force || outSig() !== mountedSig){ remountAll(); pushMeta(); }
  if(room) talkChain = talkChain.then(recoverMic);
}
let devTimer = null;
try{ navigator.mediaDevices.addEventListener('devicechange', () => { clearTimeout(devTimer); devTimer = setTimeout(() => refreshOutputs(false), 700); }); }catch{}
$('refreshDev').onclick = async () => { await loadDevices(true); if(room){ remountAll(); pushMeta(); } };
loadDevices(false);

// if the active microphone vanished (for example a Bluetooth headset switched off), pick up the default one again
async function recoverMic(){
  const lp = room?.localParticipant;
  if(!lp || !LK || !$('optMic').checked) return;
  try{
    const pub = lp.getTrackPublication?.(LK.Track.Source.Microphone);
    const mt = pub?.track?.mediaStreamTrack;
    if(!mt || mt.readyState !== 'ended') return;
    await lp.unpublishTrack(pub.track, true);
    await lp.setMicrophoneEnabled(true);
    if(!micOn()) await lp.setMicrophoneEnabled(false);
    setStatus('Microphone reconnected');
  }catch(e){ setStatus('Microphone: ' + e.message, true); }
}

/* ---------------- sound ---------------- */
let actx = null;
function tone(seq){
  if(!$('optChime').checked) return;
  try{
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if(actx.state === 'suspended') actx.resume();
    let t = actx.currentTime;
    for(const [f, d] of seq){
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(.18, t + .01); g.gain.exponentialRampToValueAtTime(.0001, t + d);
      o.connect(g).connect(actx.destination); o.start(t); o.stop(t + d + .02); t += d * .85;
    }
  }catch{}
}
const CHIME = [[880, .14], [1175, .22]];
const RING  = [[988, .16], [784, .16], [988, .16], [784, .16], [988, .3]];
function speak(text){ try{ speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance(text)); }catch{} }

/* ---------------- connect ---------------- */
async function connect(){
  LK = window.LivekitClient;
  if(!LK){ setStatus('LiveKit library failed to load. Check your connection.', true); return; }
  const url = $('lkUrl').value.trim(), key = $('lkKey').value.trim(), secret = $('lkSecret').value.trim();
  let token = (key && secret) ? '' : $('lkToken').value.trim();   // minted token wins over a stale pasted one
  if(!url || (!token && !(key && secret))){ setStatus('Enter the server URL, API key and secret in Setup.', true); showTab('setup'); return; }
  if(!$('devName').value.trim()){ $('devName').value = 'Hub'; store.set('devName', 'Hub'); }
  $('connect').disabled = true; $('who').textContent = 'CONNECTING'; setStatus('Connecting...');
  try{
    if(!token) token = await forgeToken(key, secret, $('lkRoom').value.trim() || 'house', slug($('devName').value) + '-' + deviceId.slice(0, 4), $('devName').value.trim(), 30);
    tone([]);                                         // unlock audio on this gesture
    // No audioOutput option here on purpose: this app picks the speaker(s) itself, LiveKit must not move them.
    room = new LK.Room({
      adaptiveStream:true, dynacast:true,
      audioCaptureDefaults:{echoCancellation:true, noiseSuppression:true, autoGainControl:true, channelCount:1, deviceId:store.get('selMic', '') || undefined},
      videoCaptureDefaults:{deviceId:store.get('selCam', '') || undefined, resolution:LK.VideoPresets.h360}
    });
    wireRoom(room);
    await room.connect(url, token);
    await room.startAudio().catch(() => {});
    const lp = room.localParticipant;
    try{ lp.setName?.($('devName').value); lp.setMetadata?.(metaObj()); }catch{}
    if($('optMic').checked){
      await lp.setMicrophoneEnabled(true).catch(e => setStatus('Microphone: ' + e.message, true));
      if(!micOn()) await lp.setMicrophoneEnabled(false);
    }
    if($('optCam').checked) await lp.setCameraEnabled(true).catch(e => setStatus('Camera: ' + e.message, true));
    onConnected();
  }catch(e){
    setStatus('Failed: ' + (e.message || e), true);
    try{ await room?.disconnect(); }catch{}
    room = null; $('connect').disabled = false; $('who').textContent = 'OFFLINE';
  }
}

function onConnected(){
  $('led').className = 'led on';
  $('title').textContent = (room.name || 'INTERCOM').toUpperCase();
  $('who').textContent = $('devName').value;
  $('connect').hidden = true; $('disconnect').hidden = false; $('connect').disabled = false;
  $('ptt').disabled = !$('optMic').checked; $('sendMsg').disabled = false; $('ringBtn').disabled = false;
  updateHint(); showPeers();
  renderTargets(); renderGrid(); registerDevice(true);
  clearInterval(heartbeat); heartbeat = setInterval(() => registerDevice(true), 30000);
  $('join').hidden = true; $('soundBtn').hidden = room.canPlaybackAudio;
  grabWake(); refreshGate(); showTab('talk');
  refreshOutputs(false);                              // speaker names only appear once the browser has allowed the microphone
}

async function disconnect(){
  clearInterval(heartbeat);
  clearTimeout(duckTimer); duck = false; rxTalk.clear(); rxLevel = false;
  await registerDevice(false);
  try{ await room?.disconnect(); }catch{}
  for(const id of [...audioEls.keys()]) unmountAudio(id);
  room = null; audioTracks.clear(); targets.clear(); for(const k in addressed) delete addressed[k]; for(const k in zoneAddr) delete zoneAddr[k];
  releaseWake();
  $('led').className = 'led'; $('title').textContent = 'INTERCOM'; $('who').textContent = 'OFFLINE';
  $('connect').hidden = false; $('disconnect').hidden = true;
  $('ptt').disabled = true; $('sendMsg').disabled = true; $('ringBtn').disabled = true;
  $('pttHint').textContent = 'CONNECT IN SETUP';
  $('grid').innerHTML = '<p class="mono dim span">NOT CONNECTED</p>';
  $('targets').innerHTML = '<button class="chip on" data-all>All</button>';
  setStatus('Disconnected'); refreshGate();
}
$('connect').onclick = connect;
$('disconnect').onclick = disconnect;

function showPeers(){
  if(!room) return;
  const n = room.remoteParticipants.size;
  setStatus('Room "' + room.name + '" / ' + (n ? n + (n === 1 ? ' other device' : ' other devices') + ' online' : 'no other devices yet'));
}
// a hub never keeps its microphone open: its own speakers would feed straight back into it
const hubOn = () => $('optHub').checked;
const openMic = () => $('optOpen').checked && !hubOn();
const micOn = () => $('optMic').checked && (talking || (openMic() && !duck));
// Phones switch to "call mode" (earpiece or quiet call volume, Bluetooth in headset mode) for as long as a microphone is held,
// even when it is muted. So while someone talks to this device the microphone is released completely, and picked up again
// when I talk myself or when they are done.
async function releaseMic(){
  const lp = room?.localParticipant;
  const pub = lp?.getTrackPublication?.(LK.Track.Source.Microphone);
  if(pub?.track) await lp.unpublishTrack(pub.track, true);
  try{ if(navigator.audioSession) navigator.audioSession.type = 'playback'; }catch{}      // Safari: media audio, not a call
}
async function applyMic(){
  const lp = room?.localParticipant; if(!lp) return;
  if(micOn()){
    try{ if(navigator.audioSession) navigator.audioSession.type = 'play-and-record'; }catch{}
    await lp.setMicrophoneEnabled(true); return;
  }
  if(duck){ await releaseMic(); return; }
  await lp.setMicrophoneEnabled(false);
}
function syncMic(){
  if(!room) return;
  talkChain = talkChain.then(applyMic).catch(e => setStatus('Microphone: ' + e.message, true));
}
function updateHint(){
  $('pttHint').textContent = !$('optMic').checked ? 'MICROPHONE IS OFF IN SETUP'
    : openMic() ? 'OPEN MIC ACTIVE' : $('latch').checked ? 'TAP TO START / STOP' : 'PRESS AND HOLD';
}
$('latch').addEventListener('change', () => { if(room) updateHint(); });

/* ---------------- wake lock ---------------- */
async function grabWake(){
  if(!$('optWake').checked || !room || !('wakeLock' in navigator)) return;
  try{ wakeLock = await navigator.wakeLock.request('screen'); }catch{}
}
function releaseWake(){ try{ wakeLock?.release(); }catch{} wakeLock = null; }
document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'visible') grabWake(); });

/* ---------------- room events ---------------- */
function myId(){ return room?.localParticipant?.identity; }
function audioAllowed(id){
  if(!$('optPlay').checked || muted.has(id)) return false;
  if(talking) return false;                           // half duplex: while I talk, my speakers are silent so they cannot echo into my mic
  const a = addressed[id];
  return !(Array.isArray(a) && !a.includes(myId()));
}
function applyAudio(id){
  const zs = zoneAddr[id], ok = audioAllowed(id);
  (audioEls.get(id) || []).forEach(o => { o.want = ok && !(Array.isArray(zs) && o.zone !== null && !zs.includes(o.zone)); o.sync(); });
}
function applyAllAudio(){ for(const id of audioEls.keys()) applyAudio(id); }
function zonesCfg(){ return store.get('zones', {}); }

// Match the saved zones with the speakers that are connected right now.
// A speaker that is off or out of range is skipped, so its sound never falls back to another speaker.
function zoneMatches(){
  const cfg = zonesCfg(), used = new Set(), found = [], missing = [];
  for(const [key, z] of Object.entries(cfg)){
    if(!z.on) continue;
    let d = outDevs.find(o => o.deviceId === key);
    if(!d && z.dev) d = outDevs.find(o => o.label === z.dev && !used.has(o.deviceId) && !(cfg[o.deviceId] && cfg[o.deviceId].on));   // same speaker, new device id
    if(!d){ missing.push(z.label || z.dev || 'Speaker'); continue; }
    if(used.has(d.deviceId)) continue;
    used.add(d.deviceId); found.push({id:d.deviceId, label:z.label || d.label || 'Speaker'});
  }
  const seen = {};
  for(const z of found){ seen[z.label] = (seen[z.label] || 0) + 1; if(seen[z.label] > 1) z.label += ' ' + seen[z.label]; }
  return {found, missing};
}
function activeZones(){ return hubOn() ? zoneMatches().found : []; }
function outSig(){
  const s = store.get('selSpk', '');
  return JSON.stringify([activeZones().map(z => z.id), s, outDevs.some(d => d.deviceId === s)]);
}

function unmountAudio(id){
  (audioEls.get(id) || []).forEach(o => { o.dead = true; try{ o.track.detach(o.el); }catch{} o.el.remove(); });
  audioEls.delete(id);
}
// Point one audio element at a speaker. It stays silent (volume 0) until that speaker has really accepted it.
// fallback: play on the default output if the speaker is gone. Zones never fall back, they stay silent and retry.
async function route(o, sink, fallback, tries = 0){
  let ok = !sink;
  if(sink){
    try{ if(!o.el.setSinkId) throw new Error('no setSinkId'); await o.el.setSinkId(sink); ok = true; }
    catch{
      if(fallback){ try{ await o.el.setSinkId?.(''); }catch{} ok = true; }
      else if(tries < 4) setTimeout(() => { if(!o.dead) route(o, sink, fallback, tries + 1); }, 2500);
    }
  }
  if(o.dead) return;
  o.ok = ok; o.sync();
}
function mountAudio(id){
  const track = audioTracks.get(id); if(!track) return;
  unmountAudio(id);
  mountedSig = outSig();
  const list = [];
  const make = (sink, zone) => {
    const el = track.attach(); el.style.display = 'none'; el.dataset.id = id; document.body.appendChild(el);
    const o = {el, track, zone, ok:false, want:false, dead:false, sync(){ this.el.volume = this.ok ? 1 : 0; this.el.muted = !this.want; }};
    list.push(o); route(o, sink, zone === null);
  };
  const zones = activeZones();
  if(zones.length) zones.forEach(z => make(z.id, z.label)); else make(store.get('selSpk', ''), null);
  audioEls.set(id, list); applyAudio(id);
}
function remountAll(){ mountedSig = outSig(); for(const id of audioTracks.keys()) mountAudio(id); }
function applyAllSinks(){ remountAll(); }
function metaObj(){
  return JSON.stringify({loc:$('devRoom').value, mic:$('optMic').checked, cam:$('optCam').checked, hub:$('optHub').checked, zones:activeZones().map(z => z.label)});
}
function pushMeta(){ try{ room?.localParticipant?.setMetadata?.(metaObj()); }catch{} }

function renderZones(){
  const cfg = zonesCfg(), box = $('zones');
  if(!outDevs.length){ box.innerHTML = '<p class="mono dim">NO SPEAKERS FOUND. PAIR ONE, THEN PRESS ALLOW ACCESS / REFRESH IN HARDWARE.</p>'; return; }
  let html = outDevs.map(d => {
    let z = cfg[d.deviceId];
    if(!z && d.label){ const k = Object.keys(cfg).find(k => cfg[k].dev === d.label && !outDevs.some(o => o.deviceId === k)); if(k) z = cfg[k]; }
    z = z || {};
    return `<div class="zone" data-id="${esc(d.deviceId)}" data-name="${esc(d.label || 'Speaker')}"><label class="sw"><span>${ico('spk')}${esc(d.label || 'Speaker')}</span><input type="checkbox" class="zon" ${z.on ? 'checked' : ''}><i></i></label><input class="zlabel" placeholder="Zone name, e.g. Kitchen" value="${esc(z.label || '')}"></div>`;
  }).join('');
  if(outDevs.some(d => !d.label)) html += '<p class="mono dim">PRESS ALLOW ACCESS / REFRESH TO SEE SPEAKER NAMES.</p>';
  const gone = zoneMatches().missing;
  if(gone.length) html += '<p class="mono dim">NOT CONNECTED: ' + gone.map(esc).join(', ').toUpperCase() + '. THEY JOIN AGAIN BY THEMSELVES.</p>';
  box.innerHTML = html;
}
$('zones').addEventListener('change', e => {
  const z = e.target.closest('.zone'); if(!z) return;
  const cfg = zonesCfg(), id = z.dataset.id, name = z.dataset.name, dev = name === 'Speaker' ? '' : name;
  if(dev) for(const k of Object.keys(cfg)) if(k !== id && cfg[k].dev === dev && !outDevs.some(o => o.deviceId === k)) delete cfg[k];   // drop the stale id of the same speaker
  cfg[id] = {on: z.querySelector('.zon').checked, label: z.querySelector('.zlabel').value.trim() || name, dev};
  store.set('zones', cfg); remountAll(); pushMeta();
});

function wireRoom(r){
  const E = LK.RoomEvent;
  r.on(E.ParticipantConnected, () => { renderGrid(); renderTargets(); showPeers(); })
   .on(E.ParticipantDisconnected, p => { unmountAudio(p.identity); audioTracks.delete(p.identity); delete addressed[p.identity]; delete zoneAddr[p.identity]; rxTalk.delete(p.identity); refreshHear(); renderGrid(); renderTargets(); showPeers(); })
   .on(E.ParticipantNameChanged, () => { renderGrid(); renderTargets(); })
   .on(E.ParticipantMetadataChanged, () => { renderGrid(); renderTargets(); })
   .on(E.TrackSubscribed, (track, pub, p) => {
     if(track.kind === 'audio'){ audioTracks.set(p.identity, track); mountAudio(p.identity); }
     renderGrid();
   })
   .on(E.TrackUnsubscribed, (track, pub, p) => {
     if(track.kind === 'audio'){ unmountAudio(p.identity); audioTracks.delete(p.identity); }
     else track.detach().forEach(e => e.remove());
     renderGrid();
   })
   .on(E.TrackMuted, renderGrid).on(E.TrackUnmuted, renderGrid)
   .on(E.ActiveSpeakersChanged, sp => {
     const ids = new Set(sp.map(s => s.identity));
     document.querySelectorAll('.tile').forEach(t => t.classList.toggle('speaking', ids.has(t.dataset.id)));
     updateDuck(sp);
   })
   .on(E.DataReceived, (payload, p) => {
     let m; try{ m = JSON.parse(new TextDecoder().decode(payload)); }catch{ return; }
     const id = p?.identity, name = p?.name || id || '?';
     if(m.t === 'msg'){ addMsg(m.from || name, m.text, m.at); tone(CHIME); if($('optTts').checked) speak(m.text); }
     else if(m.t === 'talk'){
       addressed[id] = m.on ? m.to : null; zoneAddr[id] = m.on ? ((m.z && m.z[myId()]) || null) : null; applyAudio(id);
       const toMe = !!m.on && (m.to === 'all' || (Array.isArray(m.to) && m.to.includes(myId())));
       if(toMe && $('optPlay').checked && !muted.has(id)) rxTalk.add(id); else rxTalk.delete(id);
       refreshHear();                                    // the message arrives before the audio, so the phone leaves call mode in time
       if(toMe) tone(CHIME);
     }
     else if(m.t === 'ring' && (m.to === 'all' || (Array.isArray(m.to) && m.to.includes(myId())))){
       $('ringFrom').textContent = (m.from || name).toUpperCase(); $('ring').hidden = false; tone(RING);
       try{ navigator.vibrate?.([300, 150, 300]); }catch{}
     }
   })
   .on(E.AudioPlaybackStatusChanged, () => { $('soundBtn').hidden = !room || room.canPlaybackAudio; })
   .on(E.Reconnecting, () => { $('led').className = 'led'; setStatus('Reconnecting...'); })
   .on(E.Reconnected, () => { $('led').className = 'led on'; showPeers(); })
   .on(E.Disconnected, () => { if(room) disconnect(); });
}
$('ringClose').onclick = () => { $('ring').hidden = true; };

// While another device is heard, this device lets go of its microphone; it comes back 0.8 s after things went quiet.
function refreshHear(){
  clearTimeout(duckTimer);
  if(rxTalk.size > 0 || rxLevel) setDuck(true);
  else if(duck) duckTimer = setTimeout(() => setDuck(false), 800);
}
function updateDuck(sp){
  if(!room) return;
  rxLevel = sp.some(s => s.identity !== myId() && audioAllowed(s.identity));
  refreshHear();
}
function setDuck(v){
  if(duck === v) return;
  duck = v; syncMic();
}

/* ---------------- house grid ---------------- */
function parseMeta(p){ try{ return JSON.parse(p.metadata || '{}'); }catch{ return {}; } }
function renderGrid(){
  if(!room) return;
  const g = $('grid'); g.innerHTML = '';
  const all = [room.localParticipant, ...room.remoteParticipants.values()];
  for(const p of all){
    const local = p === room.localParticipant, meta = parseMeta(p);
    const t = document.createElement('div'); t.className = 'tile'; t.dataset.id = p.identity;
    const pic = document.createElement('div'); pic.className = 'pic';
    const cam = p.getTrackPublication?.(LK.Track.Source.Camera);
    if(cam?.track && !cam.isMuted){ const v = cam.track.attach(); v.muted = true; v.playsInline = true; pic.style.display = 'block'; pic.appendChild(v); }
    else pic.innerHTML = meta.mic === false ? ico('spk') : ico('mic');
    t.appendChild(pic);
    t.insertAdjacentHTML('beforeend', '<span class="dotlive"></span>');
    const m = document.createElement('div'); m.className = 'meta';
    m.innerHTML = `<div><b>${esc(p.name || p.identity)}${local ? ' (you)' : ''}</b><small>${esc(meta.hub ? 'HUB / ' + ((meta.zones || []).length) + ' SPEAKERS' : (meta.loc || (local ? 'this device' : 'device')))}</small></div>`;
    if(!local){
      const b = document.createElement('button'), off = muted.has(p.identity);
      b.className = off ? 'off' : ''; b.innerHTML = ico(off ? 'mute' : 'spk'); b.setAttribute('aria-label', off ? 'Unmute' : 'Mute');
      b.onclick = () => { off ? muted.delete(p.identity) : muted.add(p.identity); applyAudio(p.identity); renderGrid(); };
      m.appendChild(b);
    }
    t.appendChild(m); g.appendChild(t);
  }
  if(all.length === 1) g.insertAdjacentHTML('beforeend', '<p class="mono dim span">NO OTHER DEVICES YET</p>');
}

/* ---------------- talk targeting ---------------- */
function renderTargets(){
  if(!room) return;
  const chips = [];
  for(const p of room.remoteParticipants.values()){
    const meta = parseMeta(p), name = p.name || p.identity;
    chips.push([p.identity, name]);
    if(meta.hub && Array.isArray(meta.zones)) for(const z of meta.zones) chips.push([p.identity + '::' + z, name + ' / ' + z]);
  }
  const valid = new Set(chips.map(c => c[0]));
  for(const k of [...targets]) if(!valid.has(k)) targets.delete(k);
  $('targets').innerHTML = `<button class="chip ${targets.size ? '' : 'on'}" data-all>All</button>` +
    chips.map(([k, label]) => `<button class="chip ${targets.has(k) ? 'on' : ''}" data-key="${esc(k)}">${esc(label)}</button>`).join('');
}
$('targets').onclick = e => {
  const b = e.target.closest('button'); if(!b || !room) return;
  if(b.dataset.all !== undefined) targets.clear();
  else targets.has(b.dataset.key) ? targets.delete(b.dataset.key) : targets.add(b.dataset.key);
  renderTargets();
};
function dest(){
  if(!targets.size) return {to:'all'};
  const ids = new Set(), whole = new Set(), z = {};
  for(const k of targets){
    const [id, zone] = k.split('::'); ids.add(id);
    if(zone === undefined) whole.add(id); else (z[id] = z[id] || []).push(zone);
  }
  for(const id of whole) delete z[id];
  return {to:[...ids], z};
}
const destIds = () => { const d = dest(); return Array.isArray(d.to) ? {destinationIdentities:d.to} : {}; };

/* ---------------- push to talk ---------------- */
let talkChain = Promise.resolve();
function setTalk(on){
  if(!room || talking === on) return talkChain;
  talking = on;
  applyAllAudio();                                    // mute or restore the speakers (half duplex)
  $('ptt').classList.toggle('live', on); $('pttText').textContent = on ? 'LIVE' : 'HOLD';
  $('led').className = on ? 'led live' : 'led on';
  const send = o => room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(o)), {reliable:true});
  talkChain = talkChain.then(async () => {
    if(!room) return;
    try{
      if(on) await send({t:'talk', on:true, ...dest()});
      await applyMic();
      if(!on) await send({t:'talk', on:false});
    }catch(e){ setStatus('Microphone: ' + e.message, true); }
  });
  return talkChain;
}
const ptt = $('ptt');
ptt.addEventListener('pointerdown', e => { e.preventDefault(); $('latch').checked ? setTalk(!talking) : setTalk(true); });
['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => ptt.addEventListener(ev, () => { if(!$('latch').checked) setTalk(false); }));
ptt.addEventListener('contextmenu', e => e.preventDefault());
document.addEventListener('keydown', e => { if(e.code === 'Space' && !e.repeat && document.activeElement === document.body && room && !ptt.disabled){ e.preventDefault(); $('latch').checked ? setTalk(!talking) : setTalk(true); } });
document.addEventListener('keyup', e => { if(e.code === 'Space' && !$('latch').checked) setTalk(false); });

$('ringBtn').onclick = async () => {
  if(!room) return;
  try{ await room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({t:'ring', ...dest(), from:$('devName').value})), {reliable:true}); setStatus('Call sent'); tone(CHIME); }
  catch(e){ setStatus('Call failed: ' + e.message, true); }
};

/* ---------------- live scope (dot matrix) ---------------- */
const cv = $('scope'), cx = cv.getContext('2d');
const COLS = 42, ROWS = 6, hist = new Array(COLS).fill(0);
let lastPush = 0;
function css(v){ return getComputedStyle(document.documentElement).getPropertyValue(v).trim(); }
function drawScope(ts){
  const w = cv.clientWidth, h = cv.clientHeight, dpr = window.devicePixelRatio || 1;
  if(cv.width !== w * dpr){ cv.width = w * dpr; cv.height = h * dpr; }
  cx.setTransform(dpr, 0, 0, dpr, 0, 0); cx.clearRect(0, 0, w, h);
  if(ts - lastPush > 70){
    lastPush = ts;
    let lvl = 0, local = 0;
    if(room){
      local = talking || openMic() ? (room.localParticipant.audioLevel || 0) : 0;
      let rem = 0; room.remoteParticipants.forEach(p => { rem = Math.max(rem, p.audioLevel || 0); });
      lvl = Math.max(local, rem);
    }
    hist.push({v: Math.min(1, Math.sqrt(lvl) * 1.3), me: local >= lvl && local > 0.01}); hist.shift();
  }
  const dim = css('--line'), fg = css('--fg'), red = css('--red');
  const sx = w / COLS, sy = h / ROWS, r = Math.min(sx, sy) * .28;
  for(let c = 0; c < COLS; c++){
    const e = hist[c], v = typeof e === 'object' ? e.v : 0, lit = Math.round(v * ROWS);
    for(let rw = 0; rw < ROWS; rw++){
      const on = (ROWS - 1 - rw) < lit;
      cx.fillStyle = on ? (e.me ? red : fg) : dim;
      cx.beginPath(); cx.arc(c * sx + sx / 2, rw * sy + sy / 2, on ? r * 1.15 : r * .7, 0, 6.2832); cx.fill();
    }
  }
  requestAnimationFrame(drawScope);
}
requestAnimationFrame(drawScope);

/* ---------------- messages ---------------- */
const QUICK = ['Dinner is ready', 'Come downstairs', 'Phone call for you', 'Time to go', 'Can you come here?'];
$('quick').innerHTML = QUICK.map(q => `<button>${esc(q)}</button>`).join('');
$('quick').onclick = e => { if(e.target.tagName === 'BUTTON') sendMessage(e.target.textContent); };
$('sendMsg').onclick = () => { const t = $('msgText').value.trim(); if(t){ sendMessage(t); $('msgText').value = ''; } };
$('msgText').addEventListener('keydown', e => { if(e.key === 'Enter'){ e.preventDefault(); $('sendMsg').click(); } });

async function sendMessage(text){
  if(!room) return;
  const m = {t:'msg', text, from:$('devName').value, at:new Date().toISOString()};
  try{ await room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(m)), {reliable:true, ...destIds()}); }
  catch(e){ setStatus('Send failed: ' + e.message, true); showTab('setup'); return; }
  addMsg('You', text, m.at, true);
  if(sb) sb.from('messages').insert({room:room.name || null, sender_id:deviceId, sender_name:m.from, body:text}).then(({error}) => { if(error) setStatus('Log failed: ' + error.message, true); });
}
function addMsg(from, text, at, me){
  const box = $('msgs'); if(box.querySelector('p')) box.innerHTML = '';
  const d = document.createElement('div'); d.className = 'msg' + (me ? ' me' : '');
  d.innerHTML = `<small>${esc(from)} / ${new Date(at || Date.now()).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})}</small>${esc(text)}`;
  box.appendChild(d); box.scrollTop = box.scrollHeight;
}

/* ---------------- supabase ---------------- */
function initSb(){
  const u = $('sbUrl').value.trim(), k = $('sbKey').value.trim();
  try{ if(sbChan && sb) sb.removeChannel(sbChan); }catch{}
  sb = null; sbChan = null;
  if(!u || !k || !window.supabase) return;
  sb = window.supabase.createClient(u, k);
  sb.from('messages').select('*').order('created_at', {ascending:false}).limit(20).then(({data}) => {
    if(data && data.length){ $('msgs').innerHTML = ''; data.reverse().forEach(m => addMsg(m.sender_name || '?', m.body, m.created_at, m.sender_id === deviceId)); }
  });
  loadRegistry();
  sbChan = sb.channel('devices-watch').on('postgres_changes', {event:'*', schema:'public', table:'devices'}, loadRegistry).subscribe();
}
async function registerDevice(online){
  if(!sb) return;
  const {error} = await sb.from('devices').upsert({
    id:deviceId, name:$('devName').value || 'Device', location:$('devRoom').value || null,
    has_mic:$('optMic').checked, has_camera:$('optCam').checked, has_speaker:$('optPlay').checked,
    online, last_seen:new Date().toISOString()
  });
  if(error){ console.warn('registry', error); $('registry').innerHTML = '<p class="mono dim">REGISTRY OFFLINE: ' + esc(error.message) + '</p>'; }
}
async function loadRegistry(){
  if(!sb) return;
  const {data} = await sb.from('devices').select('*').order('name');
  const now = Date.now();
  $('registry').innerHTML = (data && data.length) ? data.map(d => {
    const live = d.online && now - new Date(d.last_seen).getTime() < 90000;
    return `<div class="reg"><span class="led ${live ? 'on' : ''}"></span><div class="nm">${esc(d.name)}<small>${esc(d.location || (live ? 'online' : 'offline'))}</small></div>${d.has_mic ? ico('mic') : ''}${d.has_camera ? ico('cam') : ''}${d.has_speaker ? ico('spk') : ''}</div>`;
  }).join('') : '<p class="mono dim">NO DEVICES YET</p>';
}
['sbUrl', 'sbKey'].forEach(id => $(id).addEventListener('change', initSb));
window.addEventListener('pagehide', () => { if(sb && room) registerDevice(false); });

/* ---------------- token forge (HS256 in the browser) ---------------- */
async function forgeToken(key, secret, roomName, identity, name, days){
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(utf8(JSON.stringify({alg:'HS256', typ:'JWT'})));
  const body = b64u(utf8(JSON.stringify({
    iss:key, sub:identity, name, nbf:now - 10, exp:now + days * 86400,
    video:{room:roomName, roomJoin:true, canPublish:true, canSubscribe:true, canPublishData:true}
  })));
  const k = await crypto.subtle.importKey('raw', utf8(secret), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, utf8(head + '.' + body));
  return head + '.' + body + '.' + b64u(sig);
}
const tfMsg = (t, bad) => { $('tfStatus').textContent = t; $('tfStatus').style.color = bad ? 'var(--red)' : ''; };
$('tfMake').onclick = async () => {
  const key = $('tfKey').value.trim() || $('lkKey').value.trim(), secret = $('tfSecret').value.trim() || $('lkSecret').value.trim(), rm = $('tfRoom').value.trim() || $('lkRoom').value.trim() || 'house', id = $('tfId').value.trim();
  const days = Math.max(1, Math.min(3650, parseInt($('tfDays').value, 10) || 365));
  if(!key || !secret || !rm || !id){ tfMsg('Fill in key, secret, room and identity.', true); return; }
  if(!crypto.subtle){ tfMsg('Needs HTTPS to sign tokens.', true); return; }
  try{ $('tfOut').value = await forgeToken(key, secret, rm, id, id, days); tfMsg('Token ready. Valid ' + days + ' days.'); }
  catch(e){ tfMsg('Failed: ' + e.message, true); }
};
async function copyText(t, ok, set = tfMsg){
  try{ await navigator.clipboard.writeText(t); set(ok); }catch{ set('Copy failed. Select and copy manually.', true); }
}
$('tfCopy').onclick = () => { if($('tfOut').value) copyText($('tfOut').value, 'Copied'); };
$('tfUse').onclick = () => {
  if(!$('tfOut').value){ tfMsg('Generate a token first.', true); return; }
  $('lkToken').value = $('tfOut').value; store.set('lkToken', $('tfOut').value);
  if(!$('devName').value) { $('devName').value = $('tfId').value; store.set('devName', $('devName').value); }
  store.set('tfRoom', $('tfRoom').value.trim()); showTab('setup'); setStatus('Token set. Add the server URL, then Connect.');
};
$('cliCopy').onclick = () => copyText($('cli').textContent, 'Copied');

/* ---------------- audio unlock (browsers need a tap before playing sound) ---------------- */
document.addEventListener('pointerdown', () => { try{ room?.startAudio().catch(() => {}); if(actx && actx.state === 'suspended') actx.resume(); }catch{} }, {passive:true});
$('soundBtn').onclick = () => { room?.startAudio().then(() => { $('soundBtn').hidden = true; }).catch(() => {}); };

/* ---------------- QR pairing ---------------- */
function qrSvg(text, dots = true){
  if(typeof qrcode === 'undefined') throw new Error('QR library missing');
  const q = qrcode(0, 'L'); q.addData(text, 'Byte'); q.make();
  const n = q.getModuleCount(), m = 4, size = n + m * 2;
  const finder = (r, c) => (r < 7 && c < 7) || (r < 7 && c >= n - 7) || (r >= n - 7 && c < 7);
  let out = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="geometricPrecision"><rect width="${size}" height="${size}" fill="#fff"/><g fill="#000">`;
  for(let r = 0; r < n; r++) for(let c = 0; c < n; c++){
    if(!q.isDark(r, c)) continue;
    out += (finder(r, c) || !dots) ? `<rect x="${c + m}" y="${r + m}" width="1.04" height="1.04"/>` : `<rect x="${c + m - .02}" y="${r + m - .02}" width="1.04" height="1.04" rx=".3"/>`;
  }
  return out + '</g></svg>';
}
const pairMsg = (t, bad) => { $('pairMsg').textContent = t || ''; $('pairMsg').style.color = bad ? 'var(--red)' : ''; };
const CODE_ALPHA = 'abcdefghjkmnpqrstuvwxyz23456789';
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), x => CODE_ALPHA[x % CODE_ALPHA.length]).join('');
$('pairMake').onclick = async () => {
  const name = $('pairName').value.trim();
  if(!name){ pairMsg('Name the phone first.', true); return; }
  const rm = $('lkRoom').value.trim() || 'house';
  $('pairMake').disabled = true;
  try{
    const id = slug(name) + '-' + Math.random().toString(36).slice(2, 6);
    const token = await forgeToken($('lkKey').value.trim(), $('lkSecret').value.trim(), rm, id, name, 365);
    const d = {u:$('lkUrl').value.trim(), t:token, n:name, r:rm};
    const su = $('sbUrl').value.trim(), sk = $('sbKey').value.trim();
    if(su && sk && (su !== CFG.supabaseUrl || sk !== CFG.supabaseKey)) d.s = [su, sk];
    const base = location.origin + location.pathname;
    let link = '', short = false, why = '';
    if(sb){
      const code = newCode();
      const {error} = await sb.rpc('create_pairing', {p_code:code, p_payload:d});
      if(error) why = error.message; else { link = base + '#c=' + code; short = true; }
    }
    if(!link) link = base + '#p=' + b64u(utf8(JSON.stringify(d)));
    $('qr').innerHTML = qrSvg(link, short); $('pairLink').value = link; $('pairOut').hidden = false;
    pairMsg(location.protocol === 'file:' ? 'Host the app (for example GitHub Pages) so phones can open this link.'
      : short ? 'Scan with the phone camera. One phone, valid 15 minutes.'
      : 'Server unavailable' + (why ? ' (' + why + ')' : '') + '. Showing a long code; hold the phone close.', location.protocol === 'file:' || !short);
  }catch(e){ pairMsg('Failed: ' + e.message, true); }
  $('pairMake').disabled = false;
};
$('pairCopy').onclick = () => copyText($('pairLink').value, 'Link copied', pairMsg);

/* ---------------- onboarding gate ---------------- */
function refreshGate(){
  const hasSecret = !!($('lkUrl').value.trim() && $('lkKey').value.trim() && $('lkSecret').value.trim());
  $('pairNeed').hidden = hasSecret; $('pairForm').hidden = !hasSecret;
  $('welcome').hidden = !!room || !!($('lkUrl').value.trim() && ($('lkToken').value.trim() || hasSecret));
}
['lkUrl', 'lkKey', 'lkSecret', 'lkToken'].forEach(id => $(id).addEventListener('input', refreshGate));

/* ---------------- chrome that hides on scroll down and only returns via Show ---------------- */
let uiHidden = false, lastY = 0, downAcc = 0;
function setUi(hide){ uiHidden = hide; document.body.classList.toggle('hide-ui', hide); $('showUi').hidden = !hide; downAcc = 0; }
window.addEventListener('scroll', () => {
  const y = Math.max(0, window.scrollY), dy = y - lastY; lastY = y;
  if(y <= 8){ if(uiHidden) setUi(false); return; }          // at the very top there is nothing to hide behind
  if(dy > 0){ downAcc += dy; if(downAcc > 28 && !uiHidden) setUi(true); } else downAcc = 0;
}, {passive:true});
$('showUi').onclick = () => setUi(false);
if(document.documentElement.requestFullscreen){
  $('fsBtn').hidden = false;
  $('fsBtn').onclick = () => { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch(() => {}); };
}

/* ---------------- start ---------------- */
function showJoin(name, msg, bad, ready){
  $('join').hidden = false; $('joinName').textContent = (name || '').toUpperCase();
  $('joinMsg').textContent = msg; $('joinMsg').style.color = bad ? 'var(--red)' : '';
  $('joinBtn').textContent = 'Join intercom'; $('joinBtn').hidden = !ready;
}
async function claimPair(){
  showJoin('', 'Fetching your settings...', false, false);
  if(!sb){ showJoin('', 'Cannot reach the server. Check your connection and scan again.', true, false); return; }
  try{
    const {data, error} = await sb.rpc('claim_pairing', {p_code: pairCode});
    if(error) throw error;
    if(!data || !data.u){ showJoin('', 'This code expired or was already used. Generate a new one on the hub.', true, false); return; }
    storePair(data); pairedAs = data.n || 'this phone';
    for(const id of Object.keys(textFields)) $(id).value = store.get(id, '');
    for(const id of ['optAuto', 'optHub']) $(id).checked = store.get(id, false);
    refreshGate(); showJoin(pairedAs, 'Ready. Tap to join the intercom.', false, true);
  }catch(e){ showJoin('', 'Pairing failed: ' + (e.message || e), true, false); }
}
$('joinBtn').onclick = () => { showJoin(pairedAs, 'Connecting...', false, false); connect(); };
$('joinClose').onclick = () => { $('join').hidden = true; };

refreshGate();
initSb();
if(pairCode) claimPair();
else if(pairedAs) showJoin(pairedAs, 'Ready. Tap to join the intercom.', false, true);
else if($('optAuto').checked && $('lkUrl').value && ($('lkToken').value || ($('lkKey').value && $('lkSecret').value))) window.addEventListener('load', () => setTimeout(connect, 400));
