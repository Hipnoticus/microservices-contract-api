import { Controller, Get, Post, Body, Query, Req, Res, HttpException, HttpStatus, Inject } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { Logger } from '../../../shared/logger/Logger';
import { MailingService, cleanFields } from '../../../application/mailing/MailingService';
import { isBrand, mauticEnabled, type Brand } from '../../../infrastructure/mailing/MauticClient';
import { CALLER_PROP } from '../auth/InternalAuth';
import { clientIp } from '../ClientIp';
import { RateLimiter } from '../RateLimiter';

const logger = new Logger('MailingController');

/** Legacy links are clicked from old e-mails: generous, but a scan of codes is cut off (LEGACY_MAIL_RATE_LIMIT_PER_HOUR). */
const legacyLimiter = new RateLimiter(parseInt(process.env.LEGACY_MAIL_RATE_LIMIT_PER_HOUR || '', 10) || 60, 60 * 60 * 1000);

const BRAND_NAME: Record<Brand, { name: string; site: string }> = {
  hipnoticus: { name: 'Hipnoticus', site: 'https://www.hipnoterapia.org' },
  hipnoonline: { name: 'Hipno Online', site: 'https://hipnoonline.com.br' },
};

/** Callers allowed on POST /mailing/subscribe (MAILING_SUBSCRIBE_CALLERS, default the Hipnoticus WordPress site). */
function subscribeCallers(): Set<string> {
  return new Set((process.env.MAILING_SUBSCRIBE_CALLERS || 'hipnoticus-site').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export function legacyPage(brand: Brand, title: string, text: string): string {
  const b = BRAND_NAME[brand];
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="robots" content="noindex">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} - ${esc(b.name)}</title>`
    + `<style>body{font-family:Arial,Helvetica,sans-serif;background:#f4f4f7;color:#222;margin:0;padding:48px 16px}`
    + `main{max-width:560px;margin:auto;background:#fff;border-radius:8px;padding:32px;box-shadow:0 1px 4px rgba(0,0,0,.08)}`
    + `h1{font-size:22px;margin-top:0}a{color:#1a6fb5}</style></head><body><main><h1>${esc(title)}</h1><p>${esc(text)}</p>`
    + `<p><a href="${b.site}">${esc(b.name)}</a></p></main></body></html>`;
}

/**
 * Mailing lists on Mautic (replaces Interspire's xml.php; websites/mautic/README.md).
 *
 * POST /mailing/subscribe          internal callers only (X-Caller + X-Caller-Token, MAILING_SUBSCRIBE_CALLERS): the
 *                                  WordPress plugins post here instead of holding Mautic credentials.
 * GET  /mailing/legacy/unsubscribe public; the email.* nginx sends Interspire's unsubscribe.php here.
 * GET  /mailing/legacy/confirm     public; the same for confirm.php.
 * Everything answers 503 while MAUTIC_ENABLED is not true (production default until the cutover).
 */
@ApiTags('Mailing')
@Controller('mailing')
export class MailingController {
  constructor(@Inject('MAILING') private readonly mailing: MailingService) {}

  @Post('subscribe')
  @ApiOperation({ summary: 'Subscribe an address to an imported Interspire list on Mautic (internal callers only)' })
  async subscribe(@Body() body: any, @Req() req: any) {
    const caller = String(req?.[CALLER_PROP] ?? '').toLowerCase();
    if (!caller || caller === 'gateway' || !subscribeCallers().has(caller)) {
      throw new HttpException({ success: false, error: 'caller not allowed' }, HttpStatus.FORBIDDEN);
    }
    if (!mauticEnabled()) throw new HttpException({ success: false, error: 'mailing disabled' }, HttpStatus.SERVICE_UNAVAILABLE);
    const brand = body?.brand ?? 'hipnoticus';
    const list = Number(body?.list);
    const email = String(body?.email ?? '').trim().toLowerCase();
    if (!isBrand(brand) || !Number.isInteger(list) || list <= 0 || !/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(email)) {
      throw new HttpException({ success: false, error: 'brand, list and a valid email are required' }, HttpStatus.BAD_REQUEST);
    }
    try {
      const contact = await this.mailing.subscribe(brand, list, email, cleanFields(body?.fields), [`source-${caller}`]);
      logger.info(`mailing subscribe caller=${caller} brand=${brand} list=${list} contact=${contact}`);
      return { success: true, contact };
    } catch (e: any) {
      logger.error(`mailing subscribe failed caller=${caller} brand=${brand} list=${list}: ${e.message}`);
      throw new HttpException({ success: false, error: 'mailing provider error' }, HttpStatus.BAD_GATEWAY);
    }
  }

  @Get('legacy/unsubscribe')
  @ApiOperation({ summary: 'Interspire unsubscribe.php links of old e-mails (public, via the email.* nginx)' })
  async legacyUnsubscribe(@Query() q: Record<string, string>, @Req() req: any, @Res() res: any) {
    return this.legacy(q, req, res, 'unsubscribe');
  }

  @Get('legacy/confirm')
  @ApiOperation({ summary: 'Interspire confirm.php links of old e-mails (public, via the email.* nginx)' })
  async legacyConfirm(@Query() q: Record<string, string>, @Req() req: any, @Res() res: any) {
    return this.legacy(q, req, res, 'confirm');
  }

  private async legacy(q: Record<string, string>, req: any, res: any, kind: 'unsubscribe' | 'confirm') {
    // Interspire parsed its parameters case-insensitively (it lowercased the keys)
    const p: Record<string, string> = {};
    for (const [k, v] of Object.entries(q ?? {})) p[k.toLowerCase()] = Array.isArray(v) ? String(v[0]) : String(v ?? '');
    const brand = p.brand;
    const send = (status: number, title: string, text: string) => {
      res.status(status).set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'no-store')
        .send(legacyPage(isBrand(brand) ? brand : 'hipnoticus', title, text));
    };
    if (!isBrand(brand)) return send(404, 'Link inválido', 'Este link não é mais válido.');
    try {
      legacyLimiter.check(clientIp(req), kind === 'unsubscribe' ? 'descadastro' : 'confirmação');
    } catch {
      return send(429, 'Muitas tentativas', 'Aguarde alguns minutos e tente novamente.');
    }
    if (!mauticEnabled()) return send(503, 'Indisponível', 'Serviço temporariamente indisponível. Tente novamente mais tarde.');
    try {
      const r = kind === 'unsubscribe'
        ? await this.mailing.legacyUnsubscribe(brand, p.m, p.c, p.l)
        : await this.mailing.legacyConfirm(brand, p.e, p.c);
      logger.info(`mailing legacy ${kind} brand=${brand} outcome=${r.outcome}`);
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
