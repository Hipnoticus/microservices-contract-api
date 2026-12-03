import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { HttpException } from '@nestjs/common';
import { MauticClient, mauticConfig, mauticEnabled, DNC_UNSUBSCRIBED } from '../src/infrastructure/mailing/MauticClient';
import { MailingService, cleanFields } from '../src/application/mailing/MailingService';
import { MailingController, cleanNotice, staffNoticeHtml } from '../src/interfaces/http/controllers/MailingController';
import { LeadController } from '../src/interfaces/http/controllers/LeadController';
import { CALLER_PROP } from '../src/interfaces/http/auth/InternalAuth';
import { allowedForCaller, callerRoutesMiddleware } from '../src/interfaces/http/auth/CallerRoutes';

// Mautic replaces Interspire (websites/mautic). These tests fake Mautic's REST API: every call is recorded.
type Call = { method: string; url: string; auth: string; body: any };
let calls: Call[] = [];
let segments: any[] = [];
let contactsByEmail: Record<string, number> = {};
let nextId = 100;

const fakeFetch = async (url: string, init: any = {}) => {
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ method: init.method, url, auth: init.headers?.Authorization, body });
  const path = url.replace(/^https?:\/\/[^/]+\/api\//, '');
  let status = 200;
  let json: any = { success: 1 };
  if (path === 'contacts/new') {
    const e = String(body.email).toLowerCase();
    contactsByEmail[e] ??= nextId++;
    status = 201; json = { contact: { id: contactsByEmail[e] } };
  } else if (path.startsWith('contacts?search=')) {
    const e = decodeURIComponent(path.split('search=')[1].split('&')[0]).replace(/^email:/, '');
    const id = contactsByEmail[e];
    json = { total: id ? 1 : 0, contacts: id ? { [id]: { id, fields: { all: { email: e } } } } : [] };
  } else if (path.startsWith('segments?')) {
    json = { total: segments.length, lists: Object.fromEntries(segments.map(s => [s.id, s])) };
  }
  return { status, text: async () => JSON.stringify(json) };
};

const cfg = { url: 'http://mautic-hipnoticus-nginx:8081', user: 'api-contract', password: 'pw-123' };
const client = () => new MauticClient(cfg, fakeFetch);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

let dir = '';
function writeLookup() {
  writeFileSync(join(dir, 'legacy-hipnoticus.json'), JSON.stringify({
    brand: 'hipnoticus', segments: { 10: 7, 20: 15 },
    u: { [sha('1234:abcdef0123456789')]: ['maria.silva@gmail.com', 10] },
    c: { [sha('joao@gmail.com:c0ffee0123')]: ['joao@gmail.com', 20] },
  }));
}

const saved = { enabled: process.env.MAUTIC_ENABLED, callers: process.env.MAILING_SUBSCRIBE_CALLERS };
beforeEach(() => {
  calls = []; nextId = 100;
  contactsByEmail = { 'maria.silva@gmail.com': 41, 'joao@gmail.com': 42 };
  segments = [{ id: 20, alias: 'iem-list-26' }, { id: 7, alias: 'iem-list-10' }];
  dir = mkdtempSync(join(tmpdir(), 'mailing-'));
  writeLookup();
  process.env.MAUTIC_ENABLED = 'true';
  delete process.env.MAILING_SUBSCRIBE_CALLERS;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of Object.entries({ MAUTIC_ENABLED: saved.enabled, MAILING_SUBSCRIBE_CALLERS: saved.callers })) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe('MauticClient', () => {
  test('feature flag and per-brand config come from the environment, default off', () => {
    expect(mauticEnabled({})).toBe(false);
    expect(mauticEnabled({ MAUTIC_ENABLED: 'false' })).toBe(false);
    expect(mauticEnabled({ MAUTIC_ENABLED: 'TRUE' })).toBe(true);
    expect(mauticConfig('hipnoticus', {})).toBeNull();
    expect(mauticConfig('hipnoonline', { MAUTIC_HIPNOONLINE_URL: 'http://x:8081/', MAUTIC_HIPNOONLINE_USER: 'u', MAUTIC_HIPNOONLINE_PASSWORD: 'p' }))
      .toEqual({ url: 'http://x:8081', user: 'u', password: 'p' });
  });

  test('upsertContact posts the fields with basic auth and returns the id', async () => {
    const id = await client().upsertContact('new@gmail.com', { firstname: 'Ana' }, ['t1']);
    expect(id).toBe(100);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe('http://mautic-hipnoticus-nginx:8081/api/contacts/new');
    expect(calls[0].auth).toBe('Basic ' + Buffer.from('api-contract:pw-123').toString('base64'));
    expect(calls[0].body).toEqual({ firstname: 'Ana', email: 'new@gmail.com', overwriteWithBlank: false, tags: ['t1'] });
  });

  test('an API error becomes a MauticError with the status, no secret in the message', async () => {
    const failing = new MauticClient(cfg, async () => ({ status: 403, text: async () => '{"errors":[{"message":"denied"}]}' }));
    await expect(failing.upsertContact('a@b.com')).rejects.toThrow(/Mautic POST contacts\/new: denied/);
    await expect(failing.upsertContact('a@b.com')).rejects.not.toThrow(/pw-123/);
  });

  test('segment ids by alias, cached', async () => {
    const c = client();
    expect(await c.segmentId('iem-list-26')).toBe(20);
    expect(await c.segmentId('iem-list-99')).toBeNull();
    expect(calls.filter(x => x.url.includes('/segments?')).length).toBe(1);
  });
});

describe('MailingService', () => {
  const svc = () => new MailingService(() => client(), dir);

  test('subscribe = contact + segment of the imported list', async () => {
    const id = await svc().subscribe('hipnoticus', 26, ' Novo@Gmail.com ', { firstname: 'N' });
    expect(id).toBe(100);
    expect(calls.map(c => `${c.method} ${c.url.split('/api/')[1].split('?')[0]}`)).toEqual([
      'POST contacts/new', 'GET segments', 'POST segments/20/contact/100/add']);
    expect(calls[0].body.email).toBe('novo@gmail.com');
  });

  test('legacy unsubscribe with the right code: do-not-contact (unsubscribed) and off the segment', async () => {
    const r = await svc().legacyUnsubscribe('hipnoticus', '1234', 'abcdef0123456789', '10');
    expect(r).toEqual({ outcome: 'done', email: 'maria.silva@gmail.com' });
    const dnc = calls.find(c => c.url.endsWith('/contacts/41/dnc/email/add'))!;
    expect(dnc.body.reason).toBe(DNC_UNSUBSCRIBED);
    expect(calls.some(c => c.url.endsWith('/segments/7/contact/41/remove'))).toBe(true);
  });

  test('legacy unsubscribe with a wrong code or a malformed id touches nothing', async () => {
    expect((await svc().legacyUnsubscribe('hipnoticus', '1234', 'wrongcode000', '10')).outcome).toBe('invalid');
    expect((await svc().legacyUnsubscribe('hipnoticus', '1234 OR 1', 'abcdef0123456789')).outcome).toBe('invalid');
    expect((await svc().legacyUnsubscribe('hipnoticus', '1234', '')).outcome).toBe('invalid');
    expect(calls.length).toBe(0);
  });

  test('no lookup file for the brand: unavailable, no call', async () => {
    expect((await svc().legacyUnsubscribe('hipnoonline', '1', 'abcdef0123')).outcome).toBe('unavailable');
    expect(calls.length).toBe(0);
  });

  test('legacy confirm puts the address on the list segment and drops the unconfirmed tag', async () => {
    const r = await svc().legacyConfirm('hipnoticus', 'JOAO@gmail.com', 'c0ffee0123');
    expect(r.outcome).toBe('done');
    expect(calls.some(c => c.url.endsWith('/segments/15/contact/42/add'))).toBe(true);
    const edit = calls.find(c => c.url.endsWith('/contacts/42/edit'))!;
    expect(edit.body).toEqual({ tags: ['-iem-unconfirmed-20'] });
  });

  test('cleanFields keeps only known aliases and short values', () => {
    expect(cleanFields({ firstname: ' Ana ', iem_full_name: 'Ana B', owner: 1, 'iem_x;drop': 'y', points: 9, phone: 21 }))
      .toEqual({ firstname: 'Ana', iem_full_name: 'Ana B', phone: '21' });
  });
});

describe('MailingController', () => {
  const ctl = () => new MailingController(new MailingService(() => client(), dir));
  const status = async (p: Promise<unknown>) => { try { await p; return 200; } catch (e) { return e instanceof HttpException ? e.getStatus() : -1; } };
  const res = () => {
    const r: any = { code: 0, headers: {} as Record<string, string>, body: '' };
    r.status = (c: number) => { r.code = c; return r; };
    r.set = (k: string, v: string) => { r.headers[k] = v; return r; };
    r.send = (b: string) => { r.body = b; return r; };
    return r;
  };

  test('POST /mailing/subscribe only for the listed internal callers', async () => {
    const body = { brand: 'hipnoticus', list: 24, email: 'curso@gmail.com', fields: { firstname: 'C' } };
    expect(await status(ctl().subscribe(body, {}))).toBe(403);
    expect(await status(ctl().subscribe(body, { [CALLER_PROP]: 'gateway' }))).toBe(403);
    expect(await status(ctl().subscribe(body, { [CALLER_PROP]: 'pendulo' }))).toBe(403);
    expect(calls.length).toBe(0);
    segments.push({ id: 19, alias: 'iem-list-24' });
    expect(await ctl().subscribe(body, { [CALLER_PROP]: 'hipnoticus-site' })).toEqual({ success: true, contact: 100 });
    expect(calls.find(c => c.url.endsWith('/contacts/new'))!.body.tags).toEqual(['source-hipnoticus-site']);
  });

  test('POST /mailing/subscribe validates and answers 503 while Mautic is disabled', async () => {
    const who = { [CALLER_PROP]: 'hipnoticus-site' };
    expect(await status(ctl().subscribe({ brand: 'x', list: 1, email: 'a@b.com' }, who))).toBe(400);
    expect(await status(ctl().subscribe({ list: 'abc', email: 'a@b.com' }, who))).toBe(400);
    expect(await status(ctl().subscribe({ list: 1, email: 'not-an-email' }, who))).toBe(400);
    process.env.MAUTIC_ENABLED = 'false';
    expect(await status(ctl().subscribe({ list: 1, email: 'a@b.com' }, who))).toBe(503);
    expect(calls.length).toBe(0);
  });

  test('Amode and Hipno Online are subscribe callers by default; caller tags are slugs, source-* is ours', async () => {
    segments.push({ id: 21, alias: 'iem-list-27' });
    const body = { brand: 'hipnoticus', list: 27, email: 'rh@empresa.com.br', fields: { firstname: 'R', iem_empresa: 'Empresa' },
      tags: ['amode-customer', 'source-forged', 'Bad Tag', 'amode-customer'] };
    expect(await ctl().subscribe(body, { [CALLER_PROP]: 'amode' })).toEqual({ success: true, contact: 100 });
    const created = calls.find(c => c.url.endsWith('/contacts/new'))!;
    expect(created.body.tags).toEqual(['source-amode', 'amode-customer']);
    expect(created.body.iem_empresa).toBe('Empresa');
    expect(calls.some(c => c.url.endsWith('/segments/21/contact/100/add'))).toBe(true);
    expect(await status(ctl().subscribe({ ...body, email: 'x@y.com' }, { [CALLER_PROP]: 'hipno-online' }))).toBe(200);
  });

  test('a relayed public form needs a Turnstile token that passes (widget secret, visitor IP)', async () => {
    segments.push({ id: 22, alias: 'iem-list-28' });
    const sv: any[] = [];
    let ok = true;
    const f = async (_u: string, init: any) => { sv.push(String(init.body)); return { ok: true, status: 200, json: async () => ({ success: ok }) }; };
    const c = ctl();
    c.formTurnstileOpts = () => ({ secret: 'signup-widget-secret', production: true, fetchFn: f as any });
    const who = { [CALLER_PROP]: 'hipnoticus-site' };
    const body = { brand: 'hipnoticus', list: 28, email: 'leitor@gmail.com', remoteIp: '198.51.100.20' };
    expect(await status(c.subscribe({ ...body, turnstileToken: '' }, who))).toBe(403);
    expect(sv.length).toBe(0);
    ok = false;
    expect(await status(c.subscribe({ ...body, turnstileToken: 'bad' }, who))).toBe(403);
    expect(calls.length).toBe(0);
    ok = true;
    expect(await status(c.subscribe({ ...body, turnstileToken: 'tok' }, who))).toBe(200);
    const form = new URLSearchParams(sv[1]);
    expect(form.get('secret')).toBe('signup-widget-secret');
    expect(form.get('remoteip')).toBe('198.51.100.20');
    // without the key (server-side signups such as the hourly course backfill) Turnstile is not asked
    expect(await status(c.subscribe(body, who))).toBe(200);
    expect(sv.length).toBe(2);
  });

  test('resubscribe lifts an unsubscribe but never a bounce', async () => {
    let dnc: any[] = [{ reason: 1, channel: 'email' }];
    const removed: string[] = [];
    const f = async (url: string, init: any = {}) => {
      if (url.endsWith('/contacts/100') && init.method === 'GET') return { status: 200, text: async () => JSON.stringify({ contact: { id: 100, doNotContact: dnc } }) };
      if (url.endsWith('/dnc/email/remove')) removed.push(url);
      return fakeFetch(url, init);
    };
    const svc = new MailingService(() => new MauticClient(cfg, f), dir);
    await svc.subscribe('hipnoticus', 26, 'volta@gmail.com', {}, [], { resubscribe: true });
    expect(removed.length).toBe(1);
    dnc = [{ reason: 2, channel: 'email' }];
    await svc.subscribe('hipnoticus', 26, 'volta@gmail.com', {}, [], { resubscribe: true });
    expect(removed.length).toBe(1);
    await svc.subscribe('hipnoticus', 26, 'volta@gmail.com', {}, []);
    expect(removed.length).toBe(1);
  });

  test('POST /mailing/unsubscribe: do-not-contact and off the segment; unknown address is not an error', async () => {
    const who = { [CALLER_PROP]: 'hipno-online' };
    expect(await ctl().unsubscribe({ brand: 'hipnoticus', list: 10, email: 'Maria.Silva@gmail.com' }, who)).toEqual({ success: true, found: true });
    expect(calls.find(c => c.url.endsWith('/contacts/41/dnc/email/add'))!.body.reason).toBe(DNC_UNSUBSCRIBED);
    expect(calls.some(c => c.url.endsWith('/segments/7/contact/41/remove'))).toBe(true);
    expect(await ctl().unsubscribe({ brand: 'hipnoticus', list: 10, email: 'nobody@gmail.com' }, who)).toEqual({ success: true, found: false });
    expect(await status(ctl().unsubscribe({ brand: 'hipnoticus', list: 10, email: 'a@b.com' }, { [CALLER_PROP]: 'pendulo' }))).toBe(403);
  });

  const LINK = { brand: 'hipnoticus', m: '1234', C: 'abcdef0123456789', L: '10', N: '5' };

  test('GET of an unsubscribe link (a person or a mail scanner) only shows the confirm button', async () => {
    const r = res();
    await ctl().legacyUnsubscribe(LINK, { headers: {} }, r);
    expect(r.code).toBe(200);
    expect(r.body).toContain('<form method="post">');
    expect(r.body).toContain('name="confirm" value="1"');
    expect(r.body).not.toContain('maria.silva@gmail.com');   // the GET does not reveal the address
    expect(r.headers['Cache-Control']).toBe('no-store');
    expect(calls.length).toBe(0);                            // nothing looked up or written in Mautic
  });

  test('POST without confirm=1 or the one-click body changes nothing', async () => {
    for (const body of [{}, { confirm: '0' }, { 'List-Unsubscribe': 'yes' }, undefined, 'List-Unsubscribe=One-Click']) {
      const r = res();
      await ctl().legacyUnsubscribePost(LINK, body as any, { headers: {} }, r);
      expect(r.body).toContain('<form method="post">');
    }
    expect(calls.length).toBe(0);
  });

  test('POST confirm=1 (the button): keys are case-insensitive like Interspire, do-not-contact', async () => {
    const r = res();
    await ctl().legacyUnsubscribePost(LINK, { confirm: '1' }, { headers: {} }, r);
    expect(r.code).toBe(200);
    expect(r.body).toContain('maria.silva@gmail.com');
    expect(r.headers['Content-Type']).toContain('text/html');
    expect(calls.some(c => c.url.endsWith('/contacts/41/dnc/email/add'))).toBe(true);
    const bad = res();
    await ctl().legacyUnsubscribePost({ brand: 'hipnoticus', M: '1', C: '<script>x</script>' }, { confirm: '1' }, { headers: {} }, bad);
    expect(bad.code).toBe(404);
    expect(bad.body).not.toContain('<script>');
  });

  test('RFC 8058 one-click POST of a mailbox provider unsubscribes without the button', async () => {
    const r = res();
    await ctl().legacyUnsubscribePost(LINK, { 'List-Unsubscribe': 'One-Click' }, { headers: {} }, r);
    expect(r.code).toBe(200);
    const dnc = calls.find(c => c.url.endsWith('/contacts/41/dnc/email/add'))!;
    expect(dnc.body.reason).toBe(DNC_UNSUBSCRIBED);
  });

  test('legacy links answer 503 while Mautic is disabled, 404 for an unknown brand', async () => {
    process.env.MAUTIC_ENABLED = '';
    const r = res();
    await ctl().legacyConfirm({ brand: 'hipnoticus', E: 'joao@gmail.com', C: 'c0ffee0123' }, { headers: {} }, r);
    expect(r.code).toBe(503);
    const u = res();
    await ctl().legacyUnsubscribe({ brand: 'evil', M: '1', C: 'abcdef' }, { headers: {} }, u);
    expect(u.code).toBe(404);
    const d = res();
    await ctl().legacyUnsubscribePost({ brand: 'hipnoticus', M: '1234', C: 'abcdef0123456789' }, { confirm: '1' }, { headers: {} }, d);
    expect(d.code).toBe(503);
    expect(calls.length).toBe(0);
  });
});

describe('POST /mailing/form-turnstile (Mautic forms, asked by the email.* nginx)', () => {
  const sv: any[] = [];
  let reply: any = { success: true };
  const f = async (url: string, init: any) => { sv.push({ url, body: String(init.body) }); return { ok: true, status: 200, json: async () => reply }; };
  const ctl = (secret = 'mautic-widget-secret', production = true) => {
    const c = new MailingController(new MailingService(() => client(), dir));
    c.turnstileOpts = () => ({ secret, production, fetchFn: f as any });
    return c;
  };
  const status = async (p: Promise<unknown>) => { try { await p; return 204; } catch (e) { return e instanceof HttpException ? e.getStatus() : -1; } };
  let n = 0;
  const req = () => ({ headers: { 'x-forwarded-for': `203.0.113.${++n % 250}` } });
  beforeEach(() => { sv.length = 0; reply = { success: true }; });

  test('no token: 403 without asking Cloudflare', async () => {
    expect(await status(ctl().formTurnstile({ brand: 'hipnoticus' }, req()))).toBe(403);
    expect(await status(ctl().formTurnstile({ brand: 'hipnoticus', token: '' }, req()))).toBe(403);
    expect(sv.length).toBe(0);
  });

  test('a valid token passes with the Mautic widget secret and the visitor IP', async () => {
    expect(await status(ctl().formTurnstile({ brand: 'hipnoonline', token: 'tok' }, req()))).toBe(204);
    const form = new URLSearchParams(sv[0].body);
    expect(form.get('secret')).toBe('mautic-widget-secret');
    expect(form.get('remoteip')).toMatch(/^203\.0\.113\./);
  });

  test('a rejected token is 403; an unknown brand is 400', async () => {
    reply = { success: false, 'error-codes': ['invalid-input-response'] };
    expect(await status(ctl().formTurnstile({ brand: 'hipnoticus', token: 'bad' }, req()))).toBe(403);
    expect(await status(ctl().formTurnstile({ brand: 'evil', token: 'tok' }, req()))).toBe(400);
  });

  test('production without MAUTIC_TURNSTILE_SECRET refuses every form (fail closed)', async () => {
    expect(await status(ctl('', true).formTurnstile({ brand: 'hipnoticus', token: 'tok' }, req()))).toBe(403);
    expect(sv.length).toBe(0);
  });

  test('the default options use MAUTIC_TURNSTILE_SECRET, never the Moses TURNSTILE_SECRET', () => {
    const saved = { m: process.env.MAUTIC_TURNSTILE_SECRET, t: process.env.TURNSTILE_SECRET };
    process.env.TURNSTILE_SECRET = 'moses-secret';
    delete process.env.MAUTIC_TURNSTILE_SECRET;
    const c = new MailingController(new MailingService(() => client(), dir));
    expect(c.turnstileOpts().secret).toBe('');
    process.env.MAUTIC_TURNSTILE_SECRET = 'mautic-secret';
    expect(c.turnstileOpts().secret).toBe('mautic-secret');
    for (const [k, v] of Object.entries({ MAUTIC_TURNSTILE_SECRET: saved.m, TURNSTILE_SECRET: saved.t })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
});

describe('POST /leads/register with MAUTIC_ENABLED', () => {
  const savedLead = { turnstile: process.env.TURNSTILE_SECRET, jwt: process.env.JWT_HS256_KEY, interspire: process.env.INTERSPIRE_TOKEN, fetch: globalThis.fetch };
  afterEach(() => {
    for (const [k, v] of Object.entries({ TURNSTILE_SECRET: savedLead.turnstile, JWT_HS256_KEY: savedLead.jwt, INTERSPIRE_TOKEN: savedLead.interspire })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    globalThis.fetch = savedLead.fetch;
  });

  test('the lead goes to Mautic (list 26 segment), never to Interspire', async () => {
    process.env.TURNSTILE_SECRET = 'test-secret-0123456789';
    process.env.INTERSPIRE_TOKEN = 'interspire-token-should-not-be-used';
    const outside: string[] = [];
    (globalThis as any).fetch = async (url: string) => {
      outside.push(String(url));
      return { ok: true, status: 200, json: async () => ({ success: true }), text: async () => '' };
    };
    const db = { query: async () => [] };
    const lead = new LeadController(db as any, new MailingService(() => client(), dir));
    const r = await lead.registerLead({ name: 'Maria da Silva', email: 'maria.nova@gmail.com', phone: '(21) 99876-5432', cpf: '', turnstileToken: 'ok' },
      { headers: { 'cf-connecting-ip': '198.51.100.7' } });
    expect(r).toEqual({ success: true });
    expect(outside.some(u => u.includes('xml.php'))).toBe(false);
    const created = calls.find(c => c.url.endsWith('/contacts/new'))!;
    expect(created.body.email).toBe('maria.nova@gmail.com');
    expect(created.body.firstname).toBe('Maria');
    expect(created.body.iem_full_name).toBe('Maria da Silva');
    expect(created.body.tags).toEqual(['source-moses-lead']);
    expect(calls.some(c => c.url.endsWith('/segments/20/contact/100/add'))).toBe(true);
  });
});

describe('CallerRoutes: the WordPress caller token only works on POST /mailing/subscribe', () => {
  test('hipnoticus-site is limited, other callers and the gateway are not', () => {
    expect(allowedForCaller('hipnoticus-site', 'POST', '/mailing/subscribe')).toBe(true);
    expect(allowedForCaller('hipnoticus-site', 'POST', '/mailing/subscribe/?x=1')).toBe(true);
    expect(allowedForCaller('hipnoticus-site', 'GET', '/mailing/subscribe')).toBe(false);
    expect(allowedForCaller('hipnoticus-site', 'POST', '/mailing/staff-notice')).toBe(true);
    expect(allowedForCaller('amode', 'POST', '/mailing/staff-notice')).toBe(false);
    expect(allowedForCaller('hipnoticus-site', 'POST', '/mailing/unsubscribe')).toBe(false);
    expect(allowedForCaller('hipnoticus-site', 'POST', '/payments/external/charge')).toBe(false);
    expect(allowedForCaller('HIPNOTICUS-SITE', 'GET', '/admin/customers')).toBe(false);
    expect(allowedForCaller('hipno-online', 'POST', '/payments/external/charge')).toBe(true);
    expect(allowedForCaller('amode', 'POST', '/mailing/subscribe')).toBe(true);
    expect(allowedForCaller('amode', 'POST', '/mailing/unsubscribe')).toBe(false);
    expect(allowedForCaller('amode', 'POST', '/payments/external/charge')).toBe(false);
    expect(allowedForCaller('gateway', 'GET', '/admin/customers')).toBe(true);
    expect(allowedForCaller(undefined, 'GET', '/packages')).toBe(true);
  });

  test('the middleware answers 403 and does not call next', () => {
    let nexted = false;
    const res: any = { headers: {}, setHeader(k: string, v: string) { this.headers[k] = v; }, end(b: string) { this.body = b; } };
    callerRoutesMiddleware(undefined, () => undefined)({ [CALLER_PROP]: 'hipnoticus-site', method: 'GET', originalUrl: '/admin/x' }, res, () => { nexted = true; });
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(403);
    callerRoutesMiddleware(undefined, () => undefined)({ [CALLER_PROP]: 'hipnoticus-site', method: 'POST', originalUrl: '/mailing/subscribe' }, res, () => { nexted = true; });
    expect(nexted).toBe(true);
  });
});

describe('POST /mailing/staff-notice (signup forms, Hipnoticus e-mail layout)', () => {
  const st = async (p: Promise<unknown>) => { try { await p; return 202; } catch (e) { return e instanceof HttpException ? e.getStatus() : -1; } };
  const make = (sent: any[], fail = false) => {
    const c = new MailingController({} as any);
    c.noticeSender = async (m) => { if (fail) throw new Error('down'); sent.push(m); };
    return c;
  };
  const body = {
    subject: '[Hipnoticus] New Subscription success\r\nBcc: x@evil.com', title: 'Novo cadastro', outcome: 'success',
    intro: 'Novo cadastro na lista.\\nNome: <b>Ana</b>',
    rows: [['E-mail', 'ana@gmail.com'], ['Pop-up', 'Técnicas Hipnóticas (#3422)'], { label: 'Telefone', value: '' }],
  };

  test('only the WordPress caller; fixed recipient; text escaped; subject on one line', async () => {
    const sent: any[] = [];
    expect(await st(make(sent).staffNotice(body, {}))).toBe(403);
    expect(await st(make(sent).staffNotice(body, { [CALLER_PROP]: 'gateway' }))).toBe(403);
    expect(await st(make(sent).staffNotice(body, { [CALLER_PROP]: 'amode' }))).toBe(403);
    expect(sent.length).toBe(0);
    expect(await make(sent).staffNotice({ ...body, to: 'other@evil.com' }, { [CALLER_PROP]: 'hipnoticus-site' })).toEqual({ success: true });
    expect(sent[0].to).toBe('contato@hipnoterapia.org');
    expect(sent[0].subject).toBe('[Hipnoticus] New Subscription success Bcc: x@evil.com');
    expect(sent[0].content).toContain('Técnicas Hipnóticas (#3422)');
    expect(sent[0].content).toContain('Nome: &lt;b&gt;Ana&lt;/b&gt;');
    expect(sent[0].content).toContain('Novo cadastro na lista.<br />');
    expect(sent[0].content).toContain('Cadastro concluído');
    expect(sent[0].content).toContain('&mdash;');
  });

  test('failure notice, missing subject 400, EmailAPI down 502', async () => {
    const sent: any[] = [];
    await make(sent).staffNotice({ ...body, outcome: 'failure' }, { [CALLER_PROP]: 'hipnoticus-site' });
    expect(sent[0].content).toContain('Cadastro não concluído');
    expect(await st(make(sent).staffNotice({ rows: [] }, { [CALLER_PROP]: 'hipnoticus-site' }))).toBe(400);
    expect(await st(make(sent, true).staffNotice(body, { [CALLER_PROP]: 'hipnoticus-site' }))).toBe(502);
  });

  test('cleanNotice limits rows and lengths; html is a full document for EmailLayout', () => {
    const n = cleanNotice({ subject: 's', rows: Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v'.repeat(900)]) });
    expect(n.rows.length).toBe(25);
    expect(n.rows[0][1].length).toBe(500);
    expect(n.outcome).toBe('success');
    expect(staffNoticeHtml(n)).toMatch(/^<!DOCTYPE html>.*<body>.*<\/body><\/html>$/s);
  });
});