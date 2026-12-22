// Dunepop shop. Runs on Cloudflare; the game files are served as static assets.
// The Stripe key is a Cloudflare secret named STRIPE_SECRET_KEY. It never belongs in this repository.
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

export default {
  async fetch(req, env) {
    const url = new URL(req.url), key = env.STRIPE_SECRET_KEY || '';
    try {
      if (url.pathname === '/api/shop') return json({ live: !!key, test: /^(sk|rk)_test_/.test(key) });
      if (!url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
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
