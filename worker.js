// Dunepop shop. Runs on Cloudflare; the game files are served as static assets.
// Google sign-in uses two more secrets, GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET. Without them the game hides sign-in.
// The Stripe key is a Cloudflare secret named STRIPE_SECRET_KEY. It never belongs in this repository.
import { DurableObject } from 'cloudflare:workers';

const ITEMS = {
  sorbet: { name: 'Sorbet sand', cents: 299 },
  reef: { name: 'Reef sand', cents: 299 },
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function stripe(env, path, form) {
  const res = await fetch((env.STRIPE_API || 'https://api.stripe.com') + '/v1/' + path, {
    method: form ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + env.STRIPE_SECRET_KEY },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const data = await res.json();
  if (!res.ok) console.error('Stripe', res.status, data.error && data.error.type, data.error && data.error.code);
  return { ok: res.ok, data };
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async t => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const cookie = (req, name) => ((req.headers.get('cookie') || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)')) || [])[1] || '';
const setCookie = (name, value, age) => `${name}=${value}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
const YEAR = 34560000, MAX_SAVE = 400000;

// One small store per player, named by a scrambled Google account number. No email or name is ever kept.
export class Player extends DurableObject {
  async signIn(hash) {
    const list = (await this.ctx.storage.get('sessions')) || [];
    await this.ctx.storage.put('sessions', [...list, hash].slice(-12));
  }
  async allowed(hash) { return ((await this.ctx.storage.get('sessions')) || []).includes(hash); }
  async read(hash) {
    if (!(await this.allowed(hash))) return null;
    const save = await this.ctx.storage.get('save');
    return { rev: save ? save.rev : 0, data: save ? save.data : null };
  }
  // A write must name the version it was based on, so two phones can't erase each other's progress.
  async write(hash, rev, data) {
    if (!(await this.allowed(hash))) return null;
    const now = await this.ctx.storage.get('save'), at = now ? now.rev : 0;
    if (rev !== at) return { stale: true };
    await this.ctx.storage.put('save', { rev: at + 1, data });
    return { rev: at + 1 };
  }
  async signOut(hash) {
    const list = (await this.ctx.storage.get('sessions')) || [];
    if (list.includes(hash)) await this.ctx.storage.put('sessions', list.filter(h => h !== hash));
  }
  async forget(hash) {
    if (!(await this.allowed(hash))) return false;
    await this.ctx.storage.deleteAll();
    return true;
  }
}

async function account(req, env, url) {
  const ready = !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.PLAYERS), path = url.pathname;
  const back = url.origin + '/api/google/back';
  const go = (to, ...cookies) => {
    const h = new Headers({ location: to, 'cache-control': 'no-store' });
    cookies.forEach(c => h.append('set-cookie', c));
    return new Response(null, { status: 302, headers: h });
  };
  if (!ready) return path === '/api/save' && req.method === 'GET' ? json({ ready: false }) : json({ error: 'Sign-in is not set up yet.' }, 503);

  if (path === '/api/google') {
    const state = random();
    return go((env.GOOGLE_AUTH || 'https://accounts.google.com/o/oauth2/v2/auth') + '?' + new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, redirect_uri: back, response_type: 'code', scope: 'openid email', state, prompt: 'select_account',
    }), setCookie('dp_state', state, 600));
  }
  if (path === '/api/google/back') {
    const state = cookie(req, 'dp_state'), code = url.searchParams.get('code'), clear = setCookie('dp_state', '', 0);
    if (!state || state !== url.searchParams.get('state') || !code) return go('/?saved=no', clear);
    const res = await fetch(env.GOOGLE_TOKEN || 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: back, grant_type: 'authorization_code' }),
    });
    const got = await res.json().catch(() => ({}));
    if (!res.ok || !got.id_token) { console.error('Google', res.status, got.error); return go('/?saved=no', clear); }
    // The token came straight from Google over HTTPS, so its claims are checked without a second signature check.
    const c = JSON.parse(atob(got.id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (c.aud !== env.GOOGLE_CLIENT_ID || !/^(https:\/\/)?accounts\.google\.com$/.test(c.iss) || !(c.exp * 1000 > Date.now()) || !c.sub) return go('/?saved=no', clear);
    const id = await sha('dunepop:google:' + c.sub), token = random();
    await env.PLAYERS.get(env.PLAYERS.idFromName(id)).signIn(await sha(token));
    return go('/?saved=yes', clear, setCookie('dp_in', id + '.' + token, YEAR));
  }

  const m = /^([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(cookie(req, 'dp_in'));
  if (!m) return path === '/api/save' && req.method === 'GET' ? json({ ready: true, in: false }) : json({ error: 'Sign in again.' }, 401);
  const player = env.PLAYERS.get(env.PLAYERS.idFromName(m[1])), hash = await sha(m[2]), tag = m[1].slice(0, 16);
  const out = data => { const r = json(data); r.headers.append('set-cookie', setCookie('dp_in', '', 0)); return r; };
  if (path === '/api/save' && req.method === 'GET') {
    const save = await player.read(hash);
    if (!save) return out({ ready: true, in: false });
    const r = json({ ready: true, in: true, id: tag, ...save });
    r.headers.append('set-cookie', setCookie('dp_in', m[0], YEAR));
    return r;
  }
  // Only the game's own pages may change anything.
  if (req.method !== 'POST' || req.headers.get('origin') !== url.origin) return json({ error: 'Not allowed.' }, 403);
  if (path === '/api/save') {
    const text = await req.text();
    if (text.length > MAX_SAVE) return json({ error: 'That save is too big.' }, 413);
    let b; try { b = JSON.parse(text); } catch (e) {}
    if (!b || !Number.isInteger(b.rev) || !b.data || !b.data.s || !Number.isInteger(b.data.s.level)) return json({ error: 'That save is not valid.' }, 400);
    const done = await player.write(hash, b.rev, b.data);
    return !done ? json({ error: 'Sign in again.' }, 401) : done.stale ? json({ error: 'Newer progress is saved.' }, 409) : json(done);
  }
  if (path === '/api/signout') { await player.signOut(hash); return out({ ok: true }); }
  if (path === '/api/forget') return (await player.forget(hash)) ? out({ ok: true }) : json({ error: 'Sign in again.' }, 401);
  return json({ error: 'Not found.' }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), key = env.STRIPE_SECRET_KEY || '';
    try {
      if (url.pathname === '/api/shop') return json({ live: !!key, test: /^(sk|rk)_test_/.test(key) });
      if (!url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
      if (/^\/api\/(google(\/back)?|save|signout|forget)$/.test(url.pathname)) return await account(req, env, url);
      if (!key) return json({ error: 'The shop is not open yet.' }, 503);

      if (url.pathname === '/api/buy' && req.method === 'POST') {
        const id = (await req.json().catch(() => ({}))).item;
        if (!Object.hasOwn(ITEMS, id)) return json({ error: 'Unknown item.' }, 400);
        const item = ITEMS[id];
        const { ok, data } = await stripe(env, 'checkout/sessions', {
          mode: 'payment',
          'line_items[0][quantity]': '1',
          'line_items[0][price_data][currency]': 'usd',
          'line_items[0][price_data][unit_amount]': String(item.cents),
          'line_items[0][price_data][product_data][name]': 'Dunepop: ' + item.name,
          'metadata[app]': 'dunepop',
          'metadata[item]': id,
          'payment_intent_data[description]': 'Dunepop: ' + item.name,
          success_url: url.origin + '/?paid={CHECKOUT_SESSION_ID}',
          cancel_url: url.origin + '/',
        });
        return ok ? json({ url: data.url }) : json({ error: 'Could not start checkout. Try again.' }, 502);
      }

      if (url.pathname === '/api/verify') {
        const s = url.searchParams.get('session') || '';
        if (!/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(s)) return json({ error: 'That code is not valid.' }, 400);
        const { ok, data } = await stripe(env, 'checkout/sessions/' + s);
        const m = (ok && data.metadata) || {};
        if (!ok || m.app !== 'dunepop' || !Object.hasOwn(ITEMS, m.item)) return json({ error: 'No purchase found for that code.' }, 404);
        if (data.payment_status !== 'paid') return json({ error: 'That payment has not gone through.' }, 402);
        return json({ item: m.item });
      }
      return json({ error: 'Not found.' }, 404);
    } catch (e) {
      console.error(e);
      return json({ error: 'Something went wrong. Try again.' }, 500);
    }
  },
};
