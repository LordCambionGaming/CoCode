import { DurableObject } from 'cloudflare:workers';
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const rand = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const json = (d, status = 200) => Response.json(d, { status });
async function hash(pw, salt) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 }, k, 256));
}
export default {
  fetch(req, env) { return env.APP.get(env.APP.idFromName('main')).fetch(req); }
};
export class App extends DurableObject {
  last = new Map(); fails = new Map();
  get db() { return this.ctx.storage; }
  async fetch(req) {
    const url = new URL(req.url), q = url.searchParams;
    if (url.pathname === '/api/ws') {
      const user = await this.db.get('s:' + q.get('token'));
      const code = q.get('stanza'), room = await this.db.get('r:' + code);
      if (!user || !room) return json({}, 403);
      const me = await this.db.get('u:' + user);
      me.rooms[code] = room.name; await this.db.put('u:' + user, me);
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [code]);
      server.serializeAttachment({ user, code });
      server.send(JSON.stringify(room));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (req.method !== 'POST') return json({}, 404);
    const b = await req.json().catch(() => ({}));
    if (url.pathname === '/api/registra' || url.pathname === '/api/accedi') {
      const user = String(b.user || '').trim().toLowerCase(), pw = String(b.pw || '');
      if (!/^[a-z0-9_]{3,20}$/.test(user) || pw.length < 8 || pw.length > 100) return json({ errore: 'Nome: 3-20 lettere o numeri. Password: almeno 8 caratteri.' }, 400);
      const f = this.fails.get(user);
      if (f && f.n >= 8 && Date.now() - f.t < 600000) return json({ errore: 'Troppi tentativi, aspetta 10 minuti.' }, 429);
      let me = await this.db.get('u:' + user);
      if (url.pathname === '/api/registra') {
        if (me) return json({ errore: 'Nome già usato.' }, 409);
        const salt = rand(16);
        me = { salt, hash: await hash(pw, salt), rooms: {} };
        await this.db.put('u:' + user, me);
      } else if (!me || await hash(pw, me.salt) !== me.hash) {
        this.fails.set(user, { n: (f?.n || 0) + 1, t: Date.now() });
        return json({ errore: 'Nome o password errati.' }, 401);
      }
      const token = rand(24); await this.db.put('s:' + token, user);
      return json({ token, user });
    }
    const user = await this.db.get('s:' + b.token);
    if (!user) return json({ errore: 'Accedi di nuovo.' }, 401);
    const me = await this.db.get('u:' + user);
    if (url.pathname === '/api/stanze') return json(me.rooms);
    if (url.pathname === '/api/nuova') {
      const code = rand(8), name = String(b.name || 'Pollaio').slice(0, 40);
      await this.db.put('r:' + code, { name, msgs: [], tasks: [] });
      me.rooms[code] = name; await this.db.put('u:' + user, me);
      return json({ code });
    }
    return json({}, 404);
  }
  broadcast(code, room) { for (const ws of this.ctx.getWebSockets(code)) ws.send(JSON.stringify(room)); }
  async change(code, fn) {
    const room = await this.db.get('r:' + code);
    fn(room); room.msgs = room.msgs.slice(-80); room.tasks = room.tasks.slice(-60);
    await this.db.put('r:' + code, room); this.broadcast(code, room); return room;
  }
  async webSocketMessage(ws, raw) {
    const { user, code } = ws.deserializeAttachment();
    if (raw.length > 3000) return;
    const d = JSON.parse(raw);
    if (d.fatto) return void await this.change(code, r => { const t = r.tasks.find(t => t.id === d.fatto); if (t) t.fatto = true; });
    const text = String(d.text || '').slice(0, 1000);
    if (!text) return;
    const room = await this.change(code, r => r.msgs.push({ name: user, text }));
    if (!/@cocode/i.test(text) || Date.now() - (this.last.get(code) || 0) < 8000) return;
    this.last.set(code, Date.now());
    await this.cocode(code, room);
  }
  async cocode(code, room) {
    let out;
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'openai/gpt-oss-120b', max_completion_tokens: 1500, response_format: { type: 'json_object' }, messages: [
          { role: 'system', content: `Sei CoCode, un pollo assistente in una chat di lavoro. Italiano, breve e utile, al massimo un "coccodè". Data: ${new Date().toISOString().slice(0, 10)}. Compiti: ${JSON.stringify(room.tasks.slice(-20))}. Rispondi SOLO con JSON {"risposta":"...","nuovi":[{"testo":"...","chi":"...","scadenza":"..."}]}; in "nuovi" solo impegni non ancora in lista.` },
          { role: 'user', content: room.msgs.slice(-25).map(m => `${m.name}: ${m.text}`).join('\n').slice(-6000) }
        ] })
      });
      if (!res.ok) throw new Error(res.status);
      out = JSON.parse((await res.json()).choices[0].message.content);
    } catch (e) {
      console.error(e.message);
      out = { risposta: 'Coccodè... non riesco a rispondere. Controlla la chiave Groq o riprova tra un minuto.' };
    }
    await this.change(code, r => {
      for (const t of out.nuovi || []) r.tasks.push({ id: rand(4), testo: String(t.testo), chi: String(t.chi || '?'), scadenza: String(t.scadenza || '') });
      r.msgs.push({ name: 'CoCode', text: String(out.risposta || 'Coccodè!') });
    });
  }
}
