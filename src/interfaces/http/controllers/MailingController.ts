import { Controller, Get, Post, Body, Query, Req, Res, HttpCode, HttpException, HttpStatus, Inject } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { Logger } from '../../../shared/logger/Logger';
import { MailingService, cleanFields, cleanTags } from '../../../application/mailing/MailingService';
import { isBrand, mauticEnabled, type Brand } from '../../../infrastructure/mailing/MauticClient';
import { CALLER_PROP } from '../auth/InternalAuth';
import { clientIp } from '../ClientIp';
import { RateLimiter } from '../RateLimiter';
import { requireTurnstile, TURNSTILE_BODY_FIELD, type TurnstileOptions } from '../Turnstile';
import { sendEmail, htmlShell, escapeHtml, type OutgoingEmail } from '../../../application/admin/EmailApiClient';

const logger = new Logger('MailingController');

/** Legacy links are clicked from old e-mails: generous, but a scan of codes is cut off (LEGACY_MAIL_RATE_LIMIT_PER_HOUR). */
const legacyLimiter = new RateLimiter(parseInt(process.env.LEGACY_MAIL_RATE_LIMIT_PER_HOUR || '', 10) || 60, 60 * 60 * 1000);
/** Mautic form submissions checked per visitor IP (MAUTIC_FORM_RATE_LIMIT_PER_HOUR); the edge nginx limits too. */
const formLimiter = new RateLimiter(parseInt(process.env.MAUTIC_FORM_RATE_LIMIT_PER_HOUR || '', 10) || 30, 60 * 60 * 1000);

/** RFC 8058: a mailbox provider's one-click unsubscribe is a POST whose body is exactly this field and value. */
export const ONE_CLICK_FIELD = 'List-Unsubscribe';
export const ONE_CLICK_VALUE = 'One-Click';

const BRAND_NAME: Record<Brand, { name: string; site: string }> = {
  hipnoticus: { name: 'Hipnoticus', site: 'https://www.hipnoterapia.org' },
  hipnoonline: { name: 'Hipno Online', site: 'https://hipnoonline.com.br' },
};

/**
 * Callers allowed on POST /mailing/subscribe and /mailing/unsubscribe (MAILING_SUBSCRIBE_CALLERS): the Hipnoticus
 * WordPress site, Amode's identity service and Hipno Online's Magento, each with its own caller token.
 */
function subscribeCallers(): Set<string> {
  return new Set((process.env.MAILING_SUBSCRIBE_CALLERS || 'hipnoticus-site,amode,hipno-online').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
}
/** Public signup forms relayed by a caller (body.turnstileToken present), per visitor IP (MAILING_FORM_RATE_LIMIT_PER_HOUR). */
const publicFormLimiter = new RateLimiter(parseInt(process.env.MAILING_FORM_RATE_LIMIT_PER_HOUR || '', 10) || 20, 60 * 60 * 1000);
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i;

/** Callers allowed on POST /mailing/staff-notice (MAILING_NOTICE_CALLERS): the WordPress site's signup forms. */
function noticeCallers(): Set<string> {
  return new Set((process.env.MAILING_NOTICE_CALLERS || 'hipnoticus-site').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
}
/** Staff notices per caller (MAILING_NOTICE_RATE_LIMIT_PER_HOUR): a flood of form posts cannot flood the inbox. */
const noticeLimiter = new RateLimiter(parseInt(process.env.MAILING_NOTICE_RATE_LIMIT_PER_HOUR || '', 10) || 120, 60 * 60 * 1000);

export interface StaffNotice {
  subject: string;
  title: string;
  intro: string;
  rows: Array<[string, string]>;
  outcome: 'success' | 'failure';
}

const oneLine = (v: unknown, max: number) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);

/**
 * body: subject, title, intro (plain text, newlines kept; a literal "\n" typed into an old pop-up message counts as
 * one), rows ([label, value] pairs or {label, value}), outcome ('success' | 'failure'). Everything is plain text.
 */
export function cleanNotice(body: any): StaffNotice {
  const subject = oneLine(body?.subject, 200);
  if (!subject) throw new HttpException({ success: false, error: 'subject is required' }, HttpStatus.BAD_REQUEST);
  const intro = String(body?.intro ?? '').replace(/\\r\\n|\\n/g, '\n').replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000);
  const rows: Array<[string, string]> = [];
  for (const r of Array.isArray(body?.rows) ? body.rows.slice(0, 25) : []) {
    const label = oneLine(Array.isArray(r) ? r[0] : r?.label, 80);
    const value = oneLine(Array.isArray(r) ? r[1] : r?.value, 500);
    if (label) rows.push([label, value]);
  }
  return { subject, title: oneLine(body?.title, 200), intro, rows, outcome: body?.outcome === 'failure' ? 'failure' : 'success' };
}

/** The notice's content; EmailAPI puts it inside the shared Hipnoticus layout (EmailLayout.java). */
export function staffNoticeHtml(n: StaffNotice): string {
  const ok = n.outcome === 'success';
  const badge = `<div style="display:inline-block;margin:0 0 14px;padding:4px 12px;border-radius:999px;font-size:11px;letter-spacing:1px;`
    + `text-transform:uppercase;font-weight:bold;color:#ffffff;background:${ok ? '#2e7d4f' : '#bf311a'};">${ok ? 'Cadastro concluído' : 'Cadastro não concluído'}</div>`;
  const title = n.title ? `<h2 style="margin:0 0 14px;font-family:Georgia,'Times New Roman',serif;font-size:21px;line-height:28px;color:#1c1412;font-weight:normal;">${escapeHtml(n.title)}</h2>` : '';
  const intro = n.intro ? `<p style="margin:0 0 18px;">${escapeHtml(n.intro).replace(/\n/g, '<br />')}</p>` : '';
  const rows = n.rows.length
    ? '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:0 0 8px;">'
      + n.rows.map(([k, v]) => `<tr><td style="padding:8px 12px 8px 0;border-bottom:1px solid #eee5dc;color:#8a7b70;font-size:13px;white-space:nowrap;vertical-align:top;">${escapeHtml(k)}</td>`
        + `<td style="padding:8px 0;border-bottom:1px solid #eee5dc;color:#1c1412;font-weight:bold;word-break:break-word;">${escapeHtml(v) || '&mdash;'}</td></tr>`).join('')
      + '</table>'
    : '';
  return htmlShell(badge + title + intro + rows);
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** `confirmButton`: adds a POST form to the same URL (query kept) with confirm=1 and that button label. */
export function legacyPage(brand: Brand, title: string, text: string, confirmButton?: string): string {
  const b = BRAND_NAME[brand];
  const form = confirmButton
    ? `<form method="post"><input type="hidden" name="confirm" value="1"><button type="submit">${esc(confirmButton)}</button></form>`
    : '';
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="robots" content="noindex">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} - ${esc(b.name)}</title>`
    + `<style>body{font-family:Arial,Helvetica,sans-serif;background:#f4f4f7;color:#222;margin:0;padding:48px 16px}`
    + `main{max-width:560px;margin:auto;background:#fff;border-radius:8px;padding:32px;box-shadow:0 1px 4px rgba(0,0,0,.08)}`
    + `h1{font-size:22px;margin-top:0}a{color:#1a6fb5}button{font-size:16px;padding:10px 20px;border:0;border-radius:6px;`
    + `background:#1a6fb5;color:#fff;cursor:pointer}</style></head><body><main><h1>${esc(title)}</h1><p>${esc(text)}</p>`
    + `${form}<p><a href="${b.site}">${esc(b.name)}</a></p></main></body></html>`;
}

/**
 * Mailing lists on Mautic (replaces Interspire's xml.php; websites/mautic/README.md).
 *
 * POST /mailing/subscribe          internal callers only (X-Caller + X-Caller-Token, MAILING_SUBSCRIBE_CALLERS): the
 *                                  WordPress plugins and forms, Amode's lead and sign-up pages (through its identity
 *                                  service) and Hipno Online's Magento post here instead of holding Mautic credentials.
 *                                  A relayed public form also sends the visitor's Turnstile token (checked here).
 * POST /mailing/unsubscribe        the same callers: do-not-contact and off the list segment (Hipno Online opt-outs).
 * POST /mailing/staff-notice       MAILING_NOTICE_CALLERS (the WordPress site): the forms' staff notice, success or
 *                                  failure, in the Hipnoticus e-mail layout through EmailAPI, to MAILING_NOTICE_TO.
 * GET  /mailing/legacy/unsubscribe public; the email.* nginx sends Interspire's unsubscribe.php here. Shows a confirm
 *                                  button only: a GET (a person, or a mail scanner pre-fetching links) never unsubscribes.
 * POST /mailing/legacy/unsubscribe public; unsubscribes when the body has confirm=1 (the button) or is the RFC 8058
 *                                  one-click "List-Unsubscribe=One-Click" of a mailbox provider. M, C, L in the query.
 * GET  /mailing/legacy/confirm     public; the same for confirm.php.
 * POST /mailing/form-turnstile     public (Docker networks only, not on the gateway): the email.* nginx asks whether
 *                                  the Turnstile token of a Mautic form submission is valid before passing it on.
 * Everything except form-turnstile answers 503 while MAUTIC_ENABLED is not true (production default until the cutover).
 */
@ApiTags('Mailing')
@Controller('mailing')
export class MailingController {
  /** Turnstile options per call (tests replace it); MAUTIC_TURNSTILE_SECRET, never Moses's TURNSTILE_SECRET. */
  turnstileOpts: () => TurnstileOptions = () => ({ secret: process.env.MAUTIC_TURNSTILE_SECRET || '' });

  constructor(@Inject('MAILING') private readonly mailing: MailingService) {}

  @Post('form-turnstile')
  @HttpCode(204)
  @ApiOperation({ summary: 'Check the Turnstile token of a Mautic form submission (called by the email.* nginx)' })
  async formTurnstile(@Body() body: any, @Req() req: any): Promise<void> {
    const brand = body?.brand;
    if (!isBrand(brand)) throw new HttpException({ error: 'unknown brand' }, HttpStatus.BAD_REQUEST);
    const ip = clientIp(req);
    formLimiter.check(ip, 'envio de formulário');
    // Widget "Mautic email" (email.hipnoterapia.org, email.hipnoonline.com.br); its own secret, not Moses's
    await requireTurnstile(body?.token, ip, `Mautic form ${brand}`, this.turnstileOpts());
    logger.info(`mailing form-turnstile brand=${brand} ok`);
  }

  /** Turnstile of the public signup forms relayed by callers (widget "Signup forms"); MAILING_TURNSTILE_SECRET. */
  formTurnstileOpts: () => TurnstileOptions = () => ({ secret: process.env.MAILING_TURNSTILE_SECRET || '' });
  private allowedCaller(req: any): string {
    const caller = String(req?.[CALLER_PROP] ?? '').toLowerCase();
    if (!caller || caller === 'gateway' || !subscribeCallers().has(caller)) {
      throw new HttpException({ success: false, error: 'caller not allowed' }, HttpStatus.FORBIDDEN);
    }
    if (!mauticEnabled()) throw new HttpException({ success: false, error: 'mailing disabled' }, HttpStatus.SERVICE_UNAVAILABLE);
    return caller;
  }
  private target(body: any): { brand: Brand; list: number; email: string } {
    const brand = body?.brand ?? 'hipnoticus';
    const list = Number(body?.list);
    const email = String(body?.email ?? '').trim().toLowerCase();
    if (!isBrand(brand) || !Number.isInteger(list) || list <= 0 || !EMAIL_RE.test(email)) {
      throw new HttpException({ success: false, error: 'brand, list and a valid email are required' }, HttpStatus.BAD_REQUEST);
    }
    return { brand, list, email };
  }
  /**
   * body: brand, list (Interspire list id = segment iem-list-<id>), email, fields (aliases), tags (slugs),
   * resubscribe (the person's own signup lifts an earlier unsubscribe), and for a public form the visitor's
   * turnstileToken + remoteIp: when the key turnstileToken is present the token must pass Cloudflare
   * (MAILING_TURNSTILE_SECRET, fail closed in production) and the visitor IP is rate limited.
   */
  @Post('subscribe')
  @ApiOperation({ summary: 'Subscribe an address to an imported Interspire list on Mautic (internal callers only)' })
  async subscribe(@Body() body: any, @Req() req: any) {
    const caller = this.allowedCaller(req);
    const { brand, list, email } = this.target(body);
    if (body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, TURNSTILE_BODY_FIELD)) {
      const ip = typeof body.remoteIp === 'string' && /^[0-9a-fA-F:.]{3,45}$/.test(body.remoteIp) ? body.remoteIp : 'unknown';
      publicFormLimiter.check(`${caller}:${ip}`, 'cadastro');
      await requireTurnstile(body[TURNSTILE_BODY_FIELD], ip, `mailing subscribe ${caller}`, this.formTurnstileOpts());
    }
    try {
      const contact = await this.mailing.subscribe(brand, list, email, cleanFields(body?.fields),
        [`source-${caller}`, ...cleanTags(body?.tags)], { resubscribe: body?.resubscribe === true });
      logger.info(`mailing subscribe caller=${caller} brand=${brand} list=${list} contact=${contact}`);
      return { success: true, contact };
    } catch (e: any) {
      logger.error(`mailing subscribe failed caller=${caller} brand=${brand} list=${list}: ${e.message}`);
      throw new HttpException({ success: false, error: 'mailing provider error' }, HttpStatus.BAD_GATEWAY);
    }
  }
  @Post('unsubscribe')
  @ApiOperation({ summary: 'Unsubscribe an address (do-not-contact) and take it off a list segment (internal callers only)' })
  async unsubscribe(@Body() body: any, @Req() req: any) {
    const caller = this.allowedCaller(req);
    const { brand, list, email } = this.target(body);
    try {
      const found = await this.mailing.unsubscribe(brand, list, email, `Unsubscribed through ${caller} (list ${list})`);
      logger.info(`mailing unsubscribe caller=${caller} brand=${brand} list=${list} found=${found}`);
      return { success: true, found };
    } catch (e: any) {
      logger.error(`mailing unsubscribe failed caller=${caller} brand=${brand} list=${list}: ${e.message}`);
      throw new HttpException({ success: false, error: 'mailing provider error' }, HttpStatus.BAD_GATEWAY);
    }
  }

  /** Sends a staff notice through EmailAPI (tests replace it). */
  noticeSender: (msg: OutgoingEmail) => Promise<void> =
    (msg) => sendEmail(process.env.EMAIL_API_URL || 'http://hipnoticus-email-api:8100', msg);

  /**
   * Staff notice of a signup form (success or failure) in the Hipnoticus e-mail layout, so the WordPress forms no
   * longer send plain-text wp_mail notices. The recipient is fixed (MAILING_NOTICE_TO, default
   * contato@hipnoterapia.org); the caller only supplies the text.
   */
  @Post('staff-notice')
  @HttpCode(202)
  @ApiOperation({ summary: 'Staff notice of a signup form in the Hipnoticus e-mail layout (internal callers only)' })
  async staffNotice(@Body() body: any, @Req() req: any) {
    const caller = String(req?.[CALLER_PROP] ?? '').toLowerCase();
    if (!caller || caller === 'gateway' || !noticeCallers().has(caller)) {
      throw new HttpException({ success: false, error: 'caller not allowed' }, HttpStatus.FORBIDDEN);
    }
    const n = cleanNotice(body);
    noticeLimiter.check(caller, 'aviso');
    const to = (process.env.MAILING_NOTICE_TO || 'contato@hipnoterapia.org').trim();
    try {
      await this.noticeSender({ to, toName: 'Hipnoticus', subject: n.subject, content: staffNoticeHtml(n) });
    } catch (e: any) {
      logger.error(`mailing staff-notice failed caller=${caller} outcome=${n.outcome}: ${e.message}`);
      throw new HttpException({ success: false, error: 'email provider error' }, HttpStatus.BAD_GATEWAY);
    }
    logger.info(`mailing staff-notice caller=${caller} outcome=${n.outcome}`);
    return { success: true };
  }

  @Get('legacy/unsubscribe')
  @ApiOperation({ summary: 'Interspire unsubscribe.php links of old e-mails: confirm page only (public, via the email.* nginx)' })
  async legacyUnsubscribe(@Query() q: Record<string, string>, @Req() req: any, @Res() res: any) {
    return this.legacy(q, req, res, 'unsubscribe-page');
  }

  @Post('legacy/unsubscribe')
  @ApiOperation({ summary: 'Interspire unsubscribe.php: confirm button (confirm=1) or RFC 8058 one-click POST' })
  async legacyUnsubscribePost(@Query() q: Record<string, string>, @Body() body: any, @Req() req: any, @Res() res: any) {
    const b = body && typeof body === 'object' ? body : {};
    const oneClick = String(b[ONE_CLICK_FIELD] ?? '') === ONE_CLICK_VALUE;
    const confirmed = String(b.confirm ?? '') === '1';
    return this.legacy(q, req, res, oneClick || confirmed ? 'unsubscribe' : 'unsubscribe-page', oneClick ? 'one-click' : 'button');
  }

  @Get('legacy/confirm')
  @ApiOperation({ summary: 'Interspire confirm.php links of old e-mails (public, via the email.* nginx)' })
  async legacyConfirm(@Query() q: Record<string, string>, @Req() req: any, @Res() res: any) {
    return this.legacy(q, req, res, 'confirm');
  }

  private async legacy(q: Record<string, string>, req: any, res: any, kind: 'unsubscribe-page' | 'unsubscribe' | 'confirm',
                       via = 'link') {
    // Interspire parsed its parameters case-insensitively (it lowercased the keys)
    const p: Record<string, string> = {};
    for (const [k, v] of Object.entries(q ?? {})) p[k.toLowerCase()] = Array.isArray(v) ? String(v[0]) : String(v ?? '');
    const brand = p.brand;
    const send = (status: number, title: string, text: string, button?: string) => {
      res.status(status).set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'no-store')
        .set('X-Robots-Tag', 'noindex').send(legacyPage(isBrand(brand) ? brand : 'hipnoticus', title, text, button));
    };
    if (!isBrand(brand)) return send(404, 'Link inválido', 'Este link não é mais válido.');
    try {
      legacyLimiter.check(clientIp(req), kind === 'confirm' ? 'confirmação' : 'descadastro');
    } catch {
      return send(429, 'Muitas tentativas', 'Aguarde alguns minutos e tente novamente.');
    }
    if (kind === 'unsubscribe-page') {
      // Nothing is looked up or written here, and the address is not shown: only the button that POSTs back.
      return send(200, 'Confirmar descadastro', 'Para não receber mais nossos e-mails, confirme no botão abaixo.',
        'Confirmar descadastro');
    }
    if (!mauticEnabled()) return send(503, 'Indisponível', 'Serviço temporariamente indisponível. Tente novamente mais tarde.');
    try {
      const r = kind === 'unsubscribe'
        ? await this.mailing.legacyUnsubscribe(brand, p.m, p.c, p.l)
        : await this.mailing.legacyConfirm(brand, p.e, p.c);
      logger.info(`mailing legacy ${kind} brand=${brand} via=${via} outcome=${r.outcome}`);
      if (r.outcome === 'done') {
        return kind === 'unsubscribe'
          ? send(200, 'Descadastro confirmado', `O endereço ${r.email} não receberá mais nossos e-mails.`)
          : send(200, 'Cadastro confirmado', `Obrigado! O endereço ${r.email} foi confirmado.`);
      }
      if (r.outcome === 'unavailable') return send(503, 'Indisponível', 'Serviço temporariamente indisponível. Tente novamente mais tarde.');
      return send(404, 'Link inválido', kind === 'unsubscribe'
        ? 'Não encontramos este cadastro. Para sair da lista, responda a qualquer e-mail nosso pedindo o descadastro.'
        : 'Este link de confirmação não é mais válido.');
    } catch (e: any) {
      logger.error(`mailing legacy ${kind} brand=${brand} failed: ${e.message}`);
      return send(502, 'Erro temporário', 'Não foi possível concluir agora. Tente novamente em alguns minutos.');
    }
  }
}
