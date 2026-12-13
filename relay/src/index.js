/*
 * Family Feud phone relay — a tiny message hub for one game room per room code.
 *
 *   wss://<worker>/room/ABCD?role=host&key=<secret>      the game (TV laptop)
 *   wss://<worker>/room/ABCD?role=phone&pid=<id>         a player's phone
 *
 * The relay never sees questions or answers. It only passes along:
 *   host  -> phones : the "view" (what phones should show: whose turn, buzzers open, team names…)
 *   phone -> host   : joins and taps (buzz, play/pass, Fast Money typing)
 * and keeps the room's player list (roster) so the TV and phones can show who has joined.
 */

const CODE_RE = /^[A-Z]{4}$/;
const AV_COUNT = 24; // avatars per edition; players keep an index, unique across the room
const SAMPLE_LINES = [
  "Welcome, welcome, WELCOME to the Stokes Family Feud! Tonight it's Team Jingle versus Team Jolly. Grandpa Joe, I've seen you at the dessert table, so I know you came ready to compete!",
  "We surveyed one hundred people... Name something you'd find in a Christmas stocking. Aunt Sue, you buzzed first. What've you got?",
  "Ohhh, a big red X! Don't worry, Cousin Ty. That answer was braver than it was correct.",
];
const IDLE_MS = 24 * 60 * 60 * 1000; // rooms clean themselves up a day after the last activity

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors() });
    // TEMPORARY: fixed voice samples for picking the game host's voice (fixed lines only; removed after the audition)
    const vs = url.pathname.match(/^\/voice-sample\/(aura-1|aura-2-en)\/([a-z]+)\/([0-9])$/);
    if (vs && env.AI) {
      const line = SAMPLE_LINES[+vs[3]]; if (!line) return json({ ok: false }, 404);
      const r = await env.AI.run('@cf/deepgram/' + vs[1], { text: line, speaker: vs[2], encoding: 'mp3' }, { returnRawResponse: true });
      return new Response(r.body, { headers: { 'Content-Type': 'audio/mpeg', ...cors() } });
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      return json({ ok: true, app: 'feud-relay', version: 1 });
    }
    const m = url.pathname.match(/^\/room\/([A-Za-z]{4})$/);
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
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/info')) {
      const hostKey = await this.ctx.storage.get('hostKey');
      const hostOnline = this.sockets('host').length > 0;
      return json({ ok: true, exists: !!hostKey, hostOnline });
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
    const msg = JSON.stringify({ t: 'roster', players: await this.roster(gone), locked, hostOnline: this.sockets('host').filter(ws => ws !== gone).length > 0 });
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

    if (a.role === 'host') {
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
      } else if (d.t === 'clear') {
        await this.ctx.storage.put('players', {});
        for (const s of this.sockets('phone')) { try { s.send('{"t":"kicked"}'); } catch (e) { } }
        await this.pushRoster();
      }
      return;
    }

    if (a.role === 'phone') {
      const pid = a.pid;
      if (d.t === 'join') {
        const name = clean(d.name), team = d.team === 1 ? 1 : 0;
        if (!name) return;
        const players = (await this.ctx.storage.get('players')) || {};
        const prev = players[pid];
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
        this.toHost({ t: 'act', pid, name: p.name, team: p.team, a: String(d.a || ''), key: d.key, q: d.q, text: typeof d.text === 'string' ? d.text.slice(0, 60) : undefined, at: Date.now() });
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
  }

  async webSocketError(ws) { await this.webSocketClose(ws); }
}

function clean(s) { return String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 18); }
function cors() { return { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': '*' }; }
function json(obj, status = 200) { return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors() } }); }

function freeAvatar(players, pid) {
  const used = new Set(Object.entries(players).filter(([q]) => q !== pid).map(([, p]) => p.av));
  const free = [...Array(AV_COUNT).keys()].filter(i => !used.has(i));
  const from = free.length ? free : [...Array(AV_COUNT).keys()];
  return from[Math.floor(Math.random() * from.length)];
}
