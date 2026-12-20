// Household Plaid: a small Vercel function that holds Plaid credentials and exposes
// read-only bank data to Claude as an MCP server.
//
//   GET  /link              page where you connect or remove banks (asks for ACCESS_KEY)
//   POST /api/*             used by that page, guarded by the x-key header
//   POST /mcp/<ACCESS_KEY>  MCP endpoint to add in Claude as a custom connector
//
// Environment variables: PLAID_CLIENT_ID, PLAID_SECRET, ACCESS_KEY, PLAID_ENV (sandbox or production),
// plus the Upstash Redis pair that Vercel adds when you attach the store (KV_REST_API_URL and
// KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN).

// Connected institutions live in one Redis hash, "items": item_id -> JSON.
function itemStore() {
  const base = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!base || !token) return null;
  const cmd = async (...args) => {
    const r = await fetch(base, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(args) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error('Storage error: ' + (j.error || r.status));
    return j.result;
  };
  return {
    async all() { const flat = (await cmd('HGETALL', 'items')) || []; const out = []; for (let i = 1; i < flat.length; i += 2) out.push(JSON.parse(flat[i])); return out; },
    async get(id) { const v = await cmd('HGET', 'items', String(id)); return v ? JSON.parse(v) : null; },
    async put(id, v) { await cmd('HSET', 'items', String(id), JSON.stringify(v)); },
    async delete(id) { await cmd('HDEL', 'items', String(id)); },
  };
}

const HOSTS = { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' };

async function plaid(env, path, body) {
  const r = await fetch((HOSTS[env.PLAID_ENV] || HOSTS.production) + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: env.PLAID_CLIENT_ID, secret: env.PLAID_SECRET, ...body }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(j.error_message || 'Plaid request failed (' + r.status + ')');
    e.code = j.error_code || 'PLAID_ERROR';
    throw e;
  }
  return j;
}

function keyOk(env, given) {
  const want = String(env.ACCESS_KEY || '');
  given = String(given || '');
  if (want.length < 24 || given.length !== want.length) return false;
  let d = 0;
  for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ given.charCodeAt(i);
  return d === 0;
}

const allItems = (env) => env.ITEMS.all();

const json = (v, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const isoDay = (d) => d.toISOString().slice(0, 10);
const problem = (item, e) => ({
  institution: item.institution,
  error: e.code || 'ERROR',
  message: e.message,
  fix: e.code === 'ITEM_LOGIN_REQUIRED' ? 'Open the /link page and reconnect this institution.' : undefined,
});

/* ---------- mapping Plaid data to the ledger's vocabulary ---------- */

function ledgerType(a) {
  const st = a.subtype || '';
  if (a.type === 'depository') return 'cash';
  if (a.type === 'credit') return 'credit_card';
  if (a.type === 'loan') return st === 'mortgage' ? 'mortgage' : 'loan';
  if (a.type === 'investment') {
    if (/crypto/.test(st)) return 'crypto';
    if (/401|403|457|ira|roth|pension|retirement|keogh|sep|simple|tsp/.test(st)) return 'retirement';
    return 'brokerage';
  }
  return 'other';
}

function ledgerCategory(pfc) {
  const p = pfc?.primary || '', d = pfc?.detailed || '';
  if (p === 'INCOME') return /DIVIDENDS|INTEREST/.test(d) ? 'Interest & dividends' : /WAGES/.test(d) ? 'Salary' : 'Other income';
  if (p === 'TRANSFER_IN' || p === 'TRANSFER_OUT') return 'Transfer';
  if (p === 'LOAN_PAYMENTS') return /CREDIT_CARD/.test(d) ? 'Transfer' : /MORTGAGE/.test(d) ? 'Housing' : 'Other';
  if (p === 'FOOD_AND_DRINK') return /GROCERIES/.test(d) ? 'Groceries' : 'Dining';
  if (p === 'RENT_AND_UTILITIES') return /RENT/.test(d) ? 'Housing' : 'Utilities';
  if (p === 'GENERAL_SERVICES') return /INSURANCE/.test(d) ? 'Insurance' : /EDUCATION|CHILDCARE/.test(d) ? 'Kids' : 'Other';
  if (p === 'GOVERNMENT_AND_NON_PROFIT') return /TAX/.test(d) ? 'Taxes' : /DONATIONS/.test(d) ? 'Giving' : 'Other';
  return (
    { ENTERTAINMENT: 'Entertainment', GENERAL_MERCHANDISE: 'Shopping', HOME_IMPROVEMENT: 'Housing', MEDICAL: 'Health',
      PERSONAL_CARE: 'Health', TRANSPORTATION: 'Transport', TRAVEL: 'Travel', BANK_FEES: 'Other' }[p] || ''
  );
}

/* ---------- tools ---------- */

async function listAccounts(env) {
  const accounts = [], problems = [];
  for (const item of await allItems(env)) {
    try {
      const r = await plaid(env, '/accounts/get', { access_token: item.access_token });
      for (const a of r.accounts || []) {
        accounts.push({
          id: a.account_id, item_id: item.item_id, institution: item.institution,
          name: a.official_name || a.name, mask: a.mask || null, type: a.type, subtype: a.subtype,
          ledger_type: ledgerType(a),
          balance: a.balances?.current ?? null, // for cards and loans this is the amount owed
          available: a.balances?.available ?? null, currency: a.balances?.iso_currency_code || 'USD',
        });
      }
    } catch (e) { problems.push(problem(item, e)); }
  }
  return { accounts, problems, as_of: new Date().toISOString() };
}

async function getTransactions(env, input) {
  const days = Math.max(1, Math.min(730, Math.round(Number(input?.days) || 30)));
  const end = new Date(), start = new Date(end.getTime() - days * 864e5);
  const transactions = [], problems = [];
  for (const item of await allItems(env)) {
    try {
      let offset = 0, total = 1;
      const names = {};
      while (offset < total && offset < 20000) {
        const r = await plaid(env, '/transactions/get', {
          access_token: item.access_token, start_date: isoDay(start), end_date: isoDay(end),
          options: { count: 500, offset, include_personal_finance_category: true },
        });
        for (const a of r.accounts || []) names[a.account_id] = a.name;
        total = r.total_transactions || 0;
        for (const t of r.transactions || []) {
          transactions.push({
            id: t.transaction_id, date: t.date,
            amount: -t.amount, // Plaid: positive is money out. Ledger: negative is spending.
            merchant: t.merchant_name || t.name, category: ledgerCategory(t.personal_finance_category),
            account_id: t.account_id, account_name: names[t.account_id] || null, pending: !!t.pending,
          });
        }
        offset += (r.transactions || []).length;
        if (!(r.transactions || []).length) break;
      }
    } catch (e) {
      // An investments-only connection has no transactions product; that is not a problem to report.
      if (!/PRODUCT|NO_ACCOUNTS/.test(e.code || '')) problems.push(problem(item, e));
    }
  }
  return { transactions, count: transactions.length, days, problems };
}

async function getHoldings(env) {
  const holdings = [], problems = [];
  for (const item of await allItems(env)) {
    try {
      const r = await plaid(env, '/investments/holdings/get', { access_token: item.access_token });
      const sec = Object.fromEntries((r.securities || []).map((s) => [s.security_id, s]));
      for (const h of r.holdings || []) {
        const s = sec[h.security_id] || {};
        holdings.push({ account_id: h.account_id, institution: item.institution, name: s.name || null, ticker: s.ticker_symbol || null,
          type: s.type || null, quantity: h.quantity, price: h.institution_price, value: h.institution_value, cost_basis: h.cost_basis ?? null });
      }
    } catch (e) {
      if (!/PRODUCT|NO_INVESTMENT/.test(e.code || '')) problems.push(problem(item, e));
    }
  }
  return { holdings, problems };
}

const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const TOOLS = [
  { name: 'list_accounts', title: 'List accounts and balances', annotations: RO,
    description: 'Every connected bank, card, brokerage and loan account with its current balance. For cards and loans, balance is the amount owed. ledger_type is the matching Household ledger account type.',
    inputSchema: { type: 'object', properties: {} }, run: listAccounts },
  { name: 'get_transactions', title: 'Get recent transactions', annotations: RO,
    description: 'Transactions from the last `days` days (default 30, max 730) across all connected accounts. amount is negative for spending and positive for money in. category uses the Household ledger categories; Transfer marks card payments and moves between own accounts.',
    inputSchema: { type: 'object', properties: { days: { type: 'number', description: 'How many days back, 1 to 730' } } }, run: getTransactions },
  { name: 'get_holdings', title: 'Get investment holdings', annotations: RO,
    description: 'Positions held in connected brokerage and retirement accounts: security, ticker, quantity, price, value and cost basis.',
    inputSchema: { type: 'object', properties: {} }, run: getHoldings },
];

/* ---------- MCP (stateless streamable HTTP) ---------- */

async function rpc(env, m) {
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id: m.id ?? null, error: { code, message } });
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return err(-32600, 'Invalid request');
  if (m.id === undefined) return null; // notification
  switch (m.method) {
    case 'initialize':
      return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'household-plaid', version: '1.0.0' },
        instructions: 'Read-only balances, transactions and holdings from the banks the owner connected through Plaid.' });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS.map(({ run, ...t }) => t) });
    case 'tools/call': {
      const t = TOOLS.find((x) => x.name === m.params?.name);
      if (!t) return err(-32602, 'Unknown tool');
      try {
        const out = await t.run(env, m.params?.arguments || {});
        return ok({ content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true });
      }
    }
    default:
      return err(-32601, 'Method not found');
  }
}

async function handleMcp(req, env) {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
  let body;
  try { body = await req.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => rpc(env, m)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202 });
  }
  const out = await rpc(env, body);
  return out ? json(out) : new Response(null, { status: 202 });
}

/* ---------- link page API ---------- */

async function handleApi(req, env, url) {
  if (!keyOk(env, req.headers.get('x-key'))) return json({ error: 'Wrong key' }, 401);
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  try {
    if (url.pathname === '/api/items') {
      return json({ items: (await allItems(env)).map((i) => ({ item_id: i.item_id, institution: i.institution, added: i.added })), env: env.PLAID_ENV || 'production' });
    }
    if (url.pathname === '/api/link-token') {
      const base = {
        user: { client_user_id: 'household' }, client_name: 'Household ledger', language: 'en', country_codes: ['US'],
        products: [body.kind === 'investments' ? 'investments' : 'transactions'],
      };
      if (base.products[0] === 'transactions') base.transactions = { days_requested: 730 };
      // Reconnecting an existing institution (update mode) takes its access token instead of products.
      if (body.item_id) {
        const item = await env.ITEMS.get(body.item_id);
        if (!item) return json({ error: 'Unknown institution' }, 404);
        delete base.products; delete base.transactions; base.access_token = item.access_token;
      }
      const redirect_uri = url.origin + '/link';
      let r;
      try { r = await plaid(env, '/link/token/create', { ...base, redirect_uri }); }
      catch (e) { r = await plaid(env, '/link/token/create', base); r.no_oauth = e.message; } // redirect URI not registered yet
      return json({ link_token: r.link_token, no_oauth: r.no_oauth || null });
    }
    if (url.pathname === '/api/exchange') {
      const r = await plaid(env, '/item/public_token/exchange', { public_token: String(body.public_token || '') });
      await env.ITEMS.put(r.item_id, {
        item_id: r.item_id, access_token: r.access_token, institution: String(body.institution || 'Unknown').slice(0, 80), added: isoDay(new Date()),
      });
      return json({ ok: true });
    }
    if (url.pathname === '/api/remove') {
      const item = await env.ITEMS.get(body.item_id);
      if (!item) return json({ error: 'Unknown institution' }, 404);
      await plaid(env, '/item/remove', { access_token: item.access_token }).catch(() => {});
      await env.ITEMS.delete(item.item_id);
      return json({ ok: true });
    }
  } catch (e) {
    return json({ error: e.message, code: e.code }, 502);
  }
  return json({ error: 'Not found' }, 404);
}

const LINK_PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Connect banks</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 20px;color:#16201b;background:#eef0ea}
h1{font-size:24px}button{font:inherit;padding:9px 14px;border-radius:8px;border:1px solid #1c5a43;background:#1c5a43;color:#fff;cursor:pointer}
button.plain{background:#fff;color:#16201b;border-color:#c9cfc4}input{font:inherit;padding:9px 10px;border-radius:8px;border:1px solid #c9cfc4;width:100%;box-sizing:border-box}
li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-top:1px solid #d5dad0}ul{list-style:none;padding:0}
.row{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0}#msg{color:#8f6206;min-height:1.5em}small{color:#5d6a62}</style></head><body>
<h1>Connect banks to Household ledger</h1>
<div id="gate"><p>Enter the access key you set for this server.</p><form id="kf"><input id="key" type="password" autocomplete="off" aria-label="Access key"><div class="row"><button>Continue</button></div></form></div>
<div id="app" hidden><p><small>Connections are read-only: balances, transactions and holdings. Nothing here can move money.</small></p>
<div class="row"><button id="add-t">Connect a bank or card</button><button id="add-i" class="plain">Connect a brokerage</button></div>
<p id="msg"></p><h2 style="font-size:18px">Connected</h2><ul id="items"></ul></div>
<script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"></script>
<script>
const $=function(i){return document.getElementById(i)},msg=function(t){$('msg').textContent=t||''};
let key=sessionStorage.getItem('hk')||'';
async function api(path,body){const r=await fetch('/api/'+path,{method:body?'POST':'GET',headers:{'x-key':key,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
  const j=await r.json().catch(function(){return{}});if(!r.ok)throw new Error(j.error||'Request failed');return j}
async function load(){
  const j=await api('items');$('gate').hidden=true;$('app').hidden=false;
  const ul=$('items');ul.textContent='';
  if(!j.items.length){const li=document.createElement('li');li.textContent='Nothing connected yet.';ul.append(li)}
  for(const it of j.items){const li=document.createElement('li'),s=document.createElement('span');s.textContent=it.institution+' (since '+it.added+')';
    const fix=document.createElement('button');fix.className='plain';fix.textContent='Reconnect';fix.onclick=function(){open(null,it.item_id)};
    const rm=document.createElement('button');rm.className='plain';rm.textContent='Remove';rm.onclick=async function(){rm.disabled=true;try{await api('remove',{item_id:it.item_id});await load()}catch(e){msg(e.message)}};
    const b=document.createElement('span');b.style.cssText='display:flex;gap:8px';b.append(fix,rm);li.append(s,b);ul.append(li)}
}
function start(token,resume){
  const h=Plaid.create({token:token,receivedRedirectUri:resume?location.href:undefined,
    onSuccess:async function(pub,meta){sessionStorage.removeItem('lt');try{if(!sessionStorage.getItem('upd'))await api('exchange',{public_token:pub,institution:meta&&meta.institution&&meta.institution.name});msg('Connected.');await load()}catch(e){msg(e.message)}},
    onExit:function(err){sessionStorage.removeItem('lt');if(err)msg(err.display_message||err.error_message||'Connection was not completed.')}});
  h.open();
}
async function open(kind,item_id){msg('Opening…');try{const j=await api('link-token',{kind:kind,item_id:item_id});
  sessionStorage.setItem('lt',j.link_token);item_id?sessionStorage.setItem('upd','1'):sessionStorage.removeItem('upd');
  msg(j.no_oauth?'Note: banks that sign in on their own site (Schwab, Chase and others) need this page registered as a redirect URI in the Plaid dashboard.':'');start(j.link_token,false)}catch(e){msg(e.message)}}
$('kf').onsubmit=async function(e){e.preventDefault();key=$('key').value.trim();try{await load();sessionStorage.setItem('hk',key)}catch(err){alert('That key was not accepted.')}};
$('add-t').onclick=function(){open('transactions')};$('add-i').onclick=function(){open('investments')};
if(key)load().then(function(){const lt=sessionStorage.getItem('lt');if(lt&&location.search.indexOf('oauth_state_id')>=0)start(lt,true)}).catch(function(){sessionStorage.removeItem('hk')});
</script></body></html>`;

async function handle(req) {
  const env = { PLAID_CLIENT_ID: process.env.PLAID_CLIENT_ID, PLAID_SECRET: process.env.PLAID_SECRET, ACCESS_KEY: process.env.ACCESS_KEY, PLAID_ENV: process.env.PLAID_ENV, ITEMS: itemStore() };
  const url = new URL(req.url);
  if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET || !env.ACCESS_KEY || !env.ITEMS) {
    return new Response('Not configured: set PLAID_CLIENT_ID, PLAID_SECRET and ACCESS_KEY, and attach an Upstash Redis store.', { status: 500 });
  }
  try {
    if (url.pathname === '/link' && req.method === 'GET') {
      return new Response(LINK_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' } });
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, env, url);
    if (url.pathname.startsWith('/mcp/')) {
      if (!keyOk(env, decodeURIComponent(url.pathname.slice(5)))) return new Response('Not found', { status: 404 });
      return await handleMcp(req, env);
    }
  } catch (e) {
    return json({ error: e.message }, 500);
  }
  return new Response('Not found', { status: 404 });
}

export const GET = handle;
export const POST = handle;
