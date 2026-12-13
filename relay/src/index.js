/*
 * Family Feud phone relay — a tiny message hub for one game room per room code.
 *
 *   wss://<worker>/room/ABCD?role=host&key=<secret>      the game (TV laptop)
 *   wss://<worker>/room/ABCD?role=phone&pid=<id>         a player's phone
 *
 *   wss://<worker>/room/ABCD?role=tv&key=<tvkey>         a TV showing the board in its own browser
 *   wss://<worker>/pair/WXYZ?role=tvwait                 a TV waiting to be paired (shows WXYZ on screen)
 *   POST https://<worker>/pair/WXYZ  {room, key}         the host pairs that TV with its room
 *
 * Phones never get questions or answers. The relay passes along:
 *   host  -> phones : the "view" (what phones should show: whose turn, buzzers open, team names…)
 *   phone -> host   : joins and taps (buzz, play/pass, Fast Money typing)
 *   host  -> TVs    : the board state and sound cues (only to TVs the host paired, with its TV key)
 * and keeps the room's player list (roster) so the TV and phones can show who has joined.
 *
 * The same worker serves the game pages (public/survey-party/…) at gamefactories.net/survey-party.
 * Every API path also works with a /survey-party (or the old /feud) prefix; old /feud page links forward.
 */

const CODE_RE = /^[A-Z]{4}$/;
const AV_COUNT = 24; // avatars per edition; players keep an index, unique across the room
const IDLE_MS = 24 * 60 * 60 * 1000; // rooms clean themselves up a day after the last activity

const TTS_MODEL = '@cf/deepgram/aura-2-en', TTS_VOICE = 'arcas';   // Buzz's voice (the robot effect is added on the TV)
const TTS_DAY_LINES = 1500, TTS_DAY_CHARS = 150000;                 // per room per day, so a leaked key can't run up a bill
const TTS_GLOBAL_DAY_CHARS = 40000;   // all rooms together, per day (about $1.20 a day at most on a paid plan)
const TTS_IP_PER_MIN = 90;            // voice requests per minute from one network

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors() });
    // the game lives at /survey-party (it was /feud before the rename: old links, QR codes and open pages keep working)
    const pre = (url.pathname.match(/^\/(survey-party|feud)(?=\/|$)/) || [])[1];
    const path = (pre ? url.pathname.slice(pre.length + 1) : url.pathname) || '/';
    const isApi = /^\/(room|pair)\/|^\/(say|health)$/.test(path) || request.headers.get('Upgrade') === 'websocket' || request.method !== 'GET';
    if (pre === 'feud' && !isApi) return Response.redirect(url.origin + '/survey-party' + (path === '/' ? '/' : path) + url.search, 301);
    if (path === '/' && pre) return Response.redirect(url.origin + '/' + pre + '/', 301);
    if (path === '/' || path === '/health') {
      return json({ ok: true, app: 'survey-party', version: 2 });
    }
    if (path === '/say' && request.method === 'POST') return say(request, env, ctx);
    const pm = path.match(/^\/pair\/([A-Za-z]{4})$/);
    if (pm) {
      const stub = env.ROOMS.get(env.ROOMS.idFromName('pair:' + pm[1].toUpperCase()));
      if (request.method === 'POST') return stub.fetch(new Request('https://room/pair/deliver', { method: 'POST', body: await request.text() }));
      if (request.headers.get('Upgrade') !== 'websocket') return json({ ok: false, error: 'websocket only' }, 400);
      return stub.fetch(request);
    }
    const m = path.match(/^\/room\/([A-Za-z]{4})$/);
    if (!m) return json({ ok: false, error: 'not found' }, 404);
    const code = m[1].toUpperCase();
    if (request.headers.get('Upgrade') !== 'websocket') {
      // a quick "does this room exist?" check for the phone page
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(new Request(`https://room/${code}/info`));
    }
    const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
    return stub.fetch(request);
  }
};

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // keep-alive pings are answered without waking the room (saves free-plan time; "seen" is updated by real messages)
    try { this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}')); } catch (e) { }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/info')) {
      const hostKey = await this.ctx.storage.get('hostKey');
      const hostOnline = this.sockets('host').length > 0;
      return json({ ok: true, exists: !!hostKey, hostOnline });
    }
    if (url.pathname === '/tts-auth') {
      // a voice line for this room: only the game (host key) or its paired TV (TV key) may ask, within a daily allowance
      let d = {}; try { d = JSON.parse(await request.text()); } catch (e) { }
      const key = String(d.key || ''), [hostKey, tvKey] = await Promise.all([this.ctx.storage.get('hostKey'), this.ctx.storage.get('tvKey')]);
      if (!key || (key !== hostKey && key !== tvKey)) return json({ ok: false, error: 'not allowed' }, 403);
      if (!this.sockets('host').length) return json({ ok: false, error: 'host offline' }, 403);   // only a game that's actually running
      const day = new Date().toISOString().slice(0, 10);
      let u = (await this.ctx.storage.get('tts')) || {}; if (u.day !== day) u = { day, lines: 0, chars: 0 };
      if (u.lines >= TTS_DAY_LINES || u.chars >= TTS_DAY_CHARS) return json({ ok: false, error: 'daily voice limit reached' }, 429);
      u.lines++; u.chars += Math.max(0, +d.chars || 0); await this.ctx.storage.put('tts', u);
      return json({ ok: true });
    }
    if (url.pathname === '/tts-global') {
      // one shared object for all rooms: a per-network rate limit (every request) and a daily character cap (new speech only)
      let d = {}; try { d = JSON.parse(await request.text()); } catch (e) { }
      const now = Date.now();
      if (d.ip) {
        this.ipHits = this.ipHits || new Map();
        const h = this.ipHits.get(d.ip) || { n: 0, t: now }; if (now - h.t > 60000) { h.n = 0; h.t = now; }
        h.n++; this.ipHits.set(d.ip, h);
        if (this.ipHits.size > 5000) this.ipHits.clear();
        if (h.n > TTS_IP_PER_MIN) return json({ ok: false, error: 'slow down' }, 429);
      }
      if (d.chars) {
        const day = new Date().toISOString().slice(0, 10);
        let g = (await this.ctx.storage.get('ttsGlobal')) || {}; if (g.day !== day) g = { day, chars: 0 };
        if (g.chars + d.chars > TTS_GLOBAL_DAY_CHARS) return json({ ok: false, error: 'voice limit' }, 429);
        g.chars += d.chars; await this.ctx.storage.put('ttsGlobal', g);
      }
      return json({ ok: true });
    }
    if (url.pathname === '/pair/deliver') {
      // the host typed this TV's code: hand the TV its room and key
      let d = {}; try { d = JSON.parse(await request.text()); } catch (e) { }
      const room = String(d.room || '').toUpperCase(), key = String(d.key || '').slice(0, 64);
      if (!CODE_RE.test(room) || key.length < 8) return json({ ok: false, error: 'bad pairing' }, 400);
      const tvs = this.sockets('tvwait'), msg = JSON.stringify({ t: 'paired', room, key });
      for (const ws of tvs) { try { ws.send(msg); } catch (e) { } }
      return json({ ok: true, delivered: tvs.length });
    }
    const role = url.searchParams.get('role');
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (role === 'host') {
      const key = (url.searchParams.get('key') || '').slice(0, 64);
      if (key.length < 8) return json({ ok: false, error: 'bad key' }, 400);
      const saved = await this.ctx.storage.get('hostKey');
      if (saved && saved !== key) {
        // the room code belongs to another game: tell the game to pick a different code
        this.ctx.acceptWebSocket(server, ['reject']);
        server.send(JSON.stringify({ t: 'taken' }));
        server.close(4001, 'room code taken');
        return new Response(null, { status: 101, webSocket: client });
      }
      if (!saved) await this.ctx.storage.put('hostKey', key);
      // only one game window drives the room; an older host connection is replaced
      for (const ws of this.sockets('host')) { try { ws.close(4002, 'replaced'); } catch (e) { } }
      this.ctx.acceptWebSocket(server, ['host']);
      server.serializeAttachment({ role: 'host' });
      for (const s of this.sockets('tv')) { try { s.send('{"t":"host","on":true}'); } catch (e) { } }
      server.send(JSON.stringify({ t: 'tvs', n: this.sockets('tv').length }));
      server.send(JSON.stringify({ t: 'roster', players: await this.roster() }));
      await this.touch();
      await this.pushRoster(); // phones learn the host is back
      return new Response(null, { status: 101, webSocket: client });
    }

    if (role === 'phone') {
      const pid = (url.searchParams.get('pid') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
      if (pid.length < 6) return json({ ok: false, error: 'bad pid' }, 400);
      // a phone reconnecting replaces its own older connection
      for (const ws of this.sockets('phone')) {
        const a = ws.deserializeAttachment() || {};
        if (a.pid === pid) { try { ws.close(4002, 'replaced'); } catch (e) { } }
      }
      this.ctx.acceptWebSocket(server, ['phone']);
      server.serializeAttachment({ role: 'phone', pid });
      const players = (await this.ctx.storage.get('players')) || {};
      const me = players[pid] || null;
      if (me) { me.seen = Date.now(); players[pid] = me; await this.ctx.storage.put('players', players); }
      const view = (await this.ctx.storage.get('view')) || null;
      const hostKey = await this.ctx.storage.get('hostKey');
      const locked = !!(await this.ctx.storage.get('locked'));
      server.send(JSON.stringify({ t: 'hello', locked, exists: !!hostKey, hostOnline: this.sockets('host').length > 0, you: me ? { pid, ...me } : { pid }, view, players: await this.roster() }));
      if (me) await this.pushRoster();
      return new Response(null, { status: 101, webSocket: client });
    }
    if (role === 'tvwait') {
      // one TV per pairing code; a second TV that picked the same code is told to pick another
      if (this.sockets('tvwait').length) {
        this.ctx.acceptWebSocket(server, ['reject']);
        server.send('{"t":"taken"}'); server.close(4001, 'code taken');
        return new Response(null, { status: 101, webSocket: client });
      }
      this.ctx.acceptWebSocket(server, ['tvwait']);
      server.serializeAttachment({ role: 'tvwait' });
      return new Response(null, { status: 101, webSocket: client });
    }

    if (role === 'tv') {
      const key = (url.searchParams.get('key') || '').slice(0, 64);
      const tvKey = await this.ctx.storage.get('tvKey');
      if (!tvKey || key !== tvKey) {
        this.ctx.acceptWebSocket(server, ['reject']);
        server.send('{"t":"badkey"}'); server.close(4003, 'not paired');
        return new Response(null, { status: 101, webSocket: client });
      }
      this.ctx.acceptWebSocket(server, ['tv']);
      server.serializeAttachment({ role: 'tv' });
      server.send(JSON.stringify({ t: 'hello', hostOnline: this.sockets('host').length > 0 }));
      this.toHost({ t: 'tvs', n: this.sockets('tv').length });
      await this.touch();
      return new Response(null, { status: 101, webSocket: client });
    }
    return json({ ok: false, error: 'bad role' }, 400);
  }

  sockets(tag) { return this.ctx.getWebSockets(tag); }

  async roster(gone) {
    const players = (await this.ctx.storage.get('players')) || {};
    const online = new Set(this.sockets('phone').filter(ws => ws !== gone).map(ws => (ws.deserializeAttachment() || {}).pid));
    return Object.entries(players)
      .map(([pid, p]) => ({ pid, name: p.name, team: p.team, av: p.av, joined: p.joined, seen: p.seen || p.joined, online: online.has(pid) }))
      .sort((a, b) => a.joined - b.joined);
  }

  async pushRoster(gone) {
    const locked = !!(await this.ctx.storage.get('locked'));
    const banned = (await this.ctx.storage.get('banned')) || {};
    const msg = JSON.stringify({ t: 'roster', players: await this.roster(gone), locked, hostOnline: this.sockets('host').filter(ws => ws !== gone).length > 0, banned: Object.entries(banned).map(([pid, name]) => ({ pid, name })) });
    for (const ws of this.ctx.getWebSockets()) { if (ws === gone) continue; try { ws.send(msg); } catch (e) { } }
  }

  toHost(obj) {
    const msg = JSON.stringify(obj);
    for (const ws of this.sockets('host')) { try { ws.send(msg); } catch (e) { } }
  }

  async touch() { await this.ctx.storage.setAlarm(Date.now() + IDLE_MS); }

  async alarm() {
    // a day with no activity: forget the room so the code can be reused
    if (this.ctx.getWebSockets().length) { await this.touch(); return; }
    await this.ctx.storage.deleteAll();
  }

  async webSocketMessage(ws, raw) {
    let d; try { d = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    if (!d || typeof d !== 'object') return;
    const a = ws.deserializeAttachment() || {};
    if (d.t === 'ping') { ws.send('{"t":"pong"}'); return; }

    if (a.role === 'tv') {
      // the TV says hello (so the host knows it's there and resends the board) or forwards a key press
      if (d.t === 'said') { this.toHost({ t: 'said', id: String(d.id || '').slice(0, 40), fail: !!d.fail }); return; }
      if (d.t === 'tvsnd') { this.toHost({ t: 'tvsnd', on: !!d.on }); return; }
      if (d.t === 'tvhello' || d.t === 'key') this.toHost(d.t === 'key' ? { t: 'tvkey', key: String(d.key || '').slice(0, 20), ctrl: !!d.ctrl, shift: !!d.shift } : { t: 'tvhello' });
      return;
    }

    if (a.role === 'host') {
      if (d.t === 'tv') {
        // board state or a sound cue for the TVs
        const msg = JSON.stringify({ t: 'tv', m: d.m });
        for (const s of this.sockets('tv')) { try { s.send(msg); } catch (e) { } }
        return;
      }
      if (d.t === 'tvkey') {
        const key = String(d.key || '').slice(0, 64);
        if (key.length >= 8 && key !== await this.ctx.storage.get('tvKey')) {
          await this.ctx.storage.put('tvKey', key);
          for (const s of this.sockets('tv')) { try { s.send('{"t":"badkey"}'); s.close(4003, 'unpaired'); } catch (e) { } }
        }
        this.toHost({ t: 'tvs', n: this.sockets('tv').length });
        return;
      }
      if (d.t === 'view') {
        // what phones should show; sent to every phone as is
        await this.ctx.storage.put('view', d.view || null);
        const msg = JSON.stringify({ t: 'view', view: d.view || null });
        for (const p of this.sockets('phone')) { try { p.send(msg); } catch (e) { } }
        await this.touch();
      } else if (d.t === 'kick' || d.t === 'move' || d.t === 'rename') {
        const players = (await this.ctx.storage.get('players')) || {};
        const p = players[d.pid];
        if (p) {
          if (d.t === 'kick') {
            delete players[d.pid];
            // a removed player can't just join again from the same phone (the host can let them back in)
            const banned = (await this.ctx.storage.get('banned')) || {}; banned[d.pid] = p.name; await this.ctx.storage.put('banned', banned);
            for (const s of this.sockets('phone')) if ((s.deserializeAttachment() || {}).pid === d.pid) { try { s.send('{"t":"kicked"}'); } catch (e) { } }
          }
          if (d.t === 'move') p.team = d.team === 1 ? 1 : 0;
          if (d.t === 'rename') p.name = clean(d.name) || p.name;
          await this.ctx.storage.put('players', players);
          await this.pushRoster();
        }
      } else if (d.t === 'resetAv') {
        const players = (await this.ctx.storage.get('players')) || {};
        const idx = [...Array(AV_COUNT).keys()].sort(() => Math.random() - .5);
        Object.values(players).forEach((p, k) => { p.av = idx[k % AV_COUNT]; });
        await this.ctx.storage.put('players', players); await this.pushRoster();
      } else if (d.t === 'lock') {
        // once a game starts, players can't switch teams or rename themselves (new players can still join)
        await this.ctx.storage.put('locked', !!d.on);
        await this.pushRoster();
      } else if (d.t === 'unban') {
        const banned = (await this.ctx.storage.get('banned')) || {};
        if (d.pid) delete banned[d.pid]; else for (const k of Object.keys(banned)) delete banned[k];
        await this.ctx.storage.put('banned', banned); await this.pushRoster();
      } else if (d.t === 'clear') {
        await this.ctx.storage.put('banned', {});
        await this.ctx.storage.put('players', {});
        for (const s of this.sockets('phone')) { try { s.send('{"t":"kicked"}'); } catch (e) { } }
        await this.pushRoster();
      }
      return;
    }

    if (a.role === 'phone') {
      const pid = a.pid;
      if (d.t === 'join') {
        const name = clean(d.name);
        if (!name) return;
        const banned = (await this.ctx.storage.get('banned')) || {};
        if (banned[pid]) { ws.send('{"t":"kicked"}'); return; }
        const players = (await this.ctx.storage.get('players')) || {};
        const prev = players[pid];
        // team 0 or 1; 2 = audience (watches and votes); 'auto' = the team with fewer players (Party Mode)
        let team = d.team === 1 ? 1 : d.team === 2 ? 2 : 0;
        if (d.team === 'auto') {
          if (prev && prev.team !== 2) team = prev.team;
          else { const n = [0, 1].map(t => Object.entries(players).filter(([q, p]) => q !== pid && p.team === t).length); team = n[1] < n[0] ? 1 : 0; }
        }
        // two "Grandma"s: the second is asked to add an initial
        const same = Object.entries(players).find(([q, p]) => q !== pid && p.name.trim().toLowerCase() === name.trim().toLowerCase());
        if (same) { ws.send(JSON.stringify({ t: 'dupName', name })); return; }
        const locked = !!(await this.ctx.storage.get('locked'));
        if (prev && locked) { ws.send(JSON.stringify({ t: 'you', you: { pid, name: prev.name, team: prev.team }, locked: true })); return; }
        players[pid] = { name, team, av: prev && prev.av !== undefined ? prev.av : freeAvatar(players, pid), joined: prev ? prev.joined : Date.now(), seen: Date.now() };
        await this.ctx.storage.put('players', players);
        ws.send(JSON.stringify({ t: 'you', you: { pid, name, team, av: players[pid].av } }));
        await this.pushRoster();
        await this.touch();
      } else if (d.t === 'av') {
        if (await this.ctx.storage.get('locked')) return;
        const players = (await this.ctx.storage.get('players')) || {};
        const i = Math.floor(+d.i);
        if (!players[pid] || !(i >= 0 && i < AV_COUNT)) return;
        if (Object.entries(players).some(([q, p]) => q !== pid && p.av === i)) { ws.send('{"t":"avTaken"}'); await this.pushRoster(); return; }
        players[pid].av = i; await this.ctx.storage.put('players', players); await this.pushRoster();
      } else if (d.t === 'leave') {
        if (await this.ctx.storage.get('locked')) return;
        const players = (await this.ctx.storage.get('players')) || {};
        delete players[pid];
        await this.ctx.storage.put('players', players);
        ws.send('{"t":"kicked"}');
        await this.pushRoster();
      } else if (d.t === 'act') {
        const players = (await this.ctx.storage.get('players')) || {};
        const p = players[pid]; if (!p) return;
        // taps go straight to the game, stamped with the time the relay got them
        this.toHost({ t: 'act', pid, name: p.name, team: p.team, a: String(d.a || ''), key: d.key, q: d.q, text: typeof d.text === 'string' ? d.text.slice(0, 60) : undefined, mid: typeof d.mid === 'string' ? d.mid.slice(0, 24) : undefined, at: Date.now() });
      }
    }
  }

  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 || !code ? 1000 : code); } catch (e) { }
    const a = ws.deserializeAttachment() || {};
    if (a.role === 'phone' && a.pid) {
      const players = (await this.ctx.storage.get('players')) || {};
      if (players[a.pid]) { players[a.pid].seen = Date.now(); await this.ctx.storage.put('players', players); }
    }
    if (a.role === 'phone' || a.role === 'host') await this.pushRoster(ws);
    if (a.role === 'tv') this.toHost({ t: 'tvs', n: this.sockets('tv').filter(s => s !== ws).length });
    if (a.role === 'host') { const m = '{"t":"host","on":false}'; for (const s of this.sockets('tv')) { if (s !== ws) try { s.send(m); } catch (e) { } } }
  }

  async webSocketError(ws) { await this.webSocketClose(ws); }
}

function clean(s) { return String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 18); }
function cors() { return { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': '*', 'Access-Control-Expose-Headers': 'X-Cache' }; }
function json(obj, status = 200) { return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors() } }); }

function freeAvatar(players, pid) {
  const used = new Set(Object.entries(players).filter(([q]) => q !== pid).map(([, p]) => p.av));
  const free = [...Array(AV_COUNT).keys()].filter(i => !used.has(i));
  const from = free.length ? free : [...Array(AV_COUNT).keys()];
  return from[Math.floor(Math.random() * from.length)];
}

/* Buzz's voice: text -> speech (MP3), cached so a line that's said again costs nothing */
async function say(request, env, ctx) {
  let d = {}; try { d = await request.json(); } catch (e) { }
  const room = String(d.room || '').toUpperCase();
  const text = String(d.text || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!CODE_RE.test(room) || !text) return json({ ok: false, error: 'bad request' }, 400);
  const glob = env.ROOMS.get(env.ROOMS.idFromName('global:tts'));
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rate = await glob.fetch(new Request('https://room/tts-global', { method: 'POST', body: JSON.stringify({ ip }) }));
  if (!rate.ok) return new Response(rate.body, { status: rate.status, headers: { 'Content-Type': 'application/json', ...cors() } });
  const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
  const auth = await stub.fetch(new Request('https://room/tts-auth', { method: 'POST', body: JSON.stringify({ key: d.key, chars: text.length }) }));
  if (!auth.ok) return new Response(auth.body, { status: auth.status, headers: { 'Content-Type': 'application/json', ...cors() } });
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(TTS_MODEL + TTS_VOICE + text)))].map(b => b.toString(16).padStart(2, '0')).join('');
  const cacheKey = new Request('https://feud-tts.cache/v2/' + hash);   // v2: v1 could hold cached error replies
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return new Response(hit.body, { headers: { 'Content-Type': 'audio/mpeg', 'X-Cache': 'hit', ...cors() } });
  if (!env.AI) return json({ ok: false, error: 'voice not set up' }, 503);
  const cap = await glob.fetch(new Request('https://room/tts-global', { method: 'POST', body: JSON.stringify({ chars: text.length }) }));
  if (!cap.ok) return new Response(cap.body, { status: cap.status, headers: { 'Content-Type': 'application/json', ...cors() } });
  let audio;
  try {
    const r = await env.AI.run(TTS_MODEL, { text, speaker: TTS_VOICE, encoding: 'mp3' }, { returnRawResponse: true });
    audio = await r.arrayBuffer();
    // only real MP3 audio counts (an error comes back as JSON, e.g. when the daily AI allowance is used up)
    const b = new Uint8Array(audio.slice(0, 3)), isMp3 = (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0);
    if (!r.ok || !isMp3) {
      const msg = new TextDecoder().decode(audio.slice(0, 400));
      const limit = r.status === 429 || /4006|daily free alloc|neurons/i.test(msg);
      return json({ ok: false, error: limit ? 'voice limit' : 'voice failed' }, limit ? 429 : 502);
    }
  } catch (e) { const limit = /4006|daily free alloc|429/i.test(String(e && e.message)); return json({ ok: false, error: limit ? 'voice limit' : 'voice failed' }, limit ? 429 : 502); }
  ctx.waitUntil(cache.put(cacheKey, new Response(audio, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=2592000' } })));
  return new Response(audio, { headers: { 'Content-Type': 'audio/mpeg', 'X-Cache': 'miss', ...cors() } });
}
