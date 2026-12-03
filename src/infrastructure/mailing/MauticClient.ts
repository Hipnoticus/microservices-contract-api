/**
 * Mautic (replaces Interspire Email Marketer; .plans/INTERSPIRE_REPLACEMENT_PLAN.md, websites/mautic/README.md).
 *
 * One Mautic per brand: hipnoticus (email.hipnoterapia.org) and hipnoonline (email.hipnoonline.com.br). ContractAPI
 * reaches each one's API on the internal listener of its edge nginx (mautic-edge network, :8081), with a dedicated
 * Mautic user whose role only covers contacts (create, view, edit; no delete) and viewing segments.
 *
 * Env: MAUTIC_ENABLED=true (default off: production keeps Interspire until the cutover), and per brand
 * MAUTIC_<BRAND>_URL, MAUTIC_<BRAND>_USER, MAUTIC_<BRAND>_PASSWORD (dev: secrets/mautic/contract.env; prod: vault).
 */
export type Brand = 'hipnoticus' | 'hipnoonline';
export const BRANDS: Brand[] = ['hipnoticus', 'hipnoonline'];

/** Mautic\LeadBundle\Entity\DoNotContact reasons */
export const DNC_UNSUBSCRIBED = 1;
export const DNC_BOUNCED = 2;

type Env = Record<string, string | undefined>;
type FetchLike = (url: string, init?: any) => Promise<any>;

export interface MauticConfig { url: string; user: string; password: string }

export function mauticEnabled(env: Env = process.env): boolean {
  return (env.MAUTIC_ENABLED ?? '').trim().toLowerCase() === 'true';
}

export function isBrand(v: unknown): v is Brand {
  return typeof v === 'string' && (BRANDS as string[]).includes(v);
}

export function mauticConfig(brand: Brand, env: Env = process.env): MauticConfig | null {
  const p = `MAUTIC_${brand.toUpperCase()}_`;
  const url = (env[p + 'URL'] ?? '').trim().replace(/\/+$/, '');
  const user = (env[p + 'USER'] ?? '').trim();
  const password = env[p + 'PASSWORD'] ?? '';
  return url && user && password ? { url, user, password } : null;
}

export class MauticError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export class MauticClient {
  private readonly auth: string;
  private segmentCache: { at: number; byAlias: Map<string, number> } | null = null;

  constructor(private readonly cfg: MauticConfig, private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i),
              private readonly timeoutMs = 10000) {
    this.auth = 'Basic ' + Buffer.from(`${cfg.user}:${cfg.password}`, 'utf8').toString('base64');
  }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await this.fetchImpl(`${this.cfg.url}/api/${path}`, {
      method,
      headers: { Authorization: this.auth, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let json: any = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    if (res.status < 200 || res.status >= 300) {
      const msg = json?.errors?.[0]?.message ?? `HTTP ${res.status}`;
      throw new MauticError(`Mautic ${method} ${path.split('?')[0]}: ${String(msg).slice(0, 200)}`, res.status);
    }
    return json;
  }

  /** Creates the contact, or updates it when the address exists (Mautic matches on the e-mail). Returns its id. */
  async upsertContact(email: string, fields: Record<string, string> = {}, tags: string[] = []): Promise<number> {
    const body: Record<string, unknown> = { ...fields, email, overwriteWithBlank: false };
    if (tags.length) body.tags = tags;
    const r = await this.call('POST', 'contacts/new', body);
    const id = Number(r?.contact?.id);
    if (!Number.isFinite(id) || id <= 0) throw new MauticError('Mautic contacts/new: no contact id', 502);
    return id;
  }

  async findContactId(email: string): Promise<number | null> {
    const q = encodeURIComponent(`email:${email}`);
    const r = await this.call('GET', `contacts?search=${q}&limit=1&minimal=true`);
    const items = r?.contacts ? Object.values(r.contacts) as any[] : [];
    const hit = items.find(c => String(c?.fields?.all?.email ?? c?.fields?.core?.email?.value ?? '').toLowerCase() === email.toLowerCase())
      ?? items[0];
    const id = Number(hit?.id);
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  async addToSegment(segmentId: number, contactId: number): Promise<void> {
    await this.call('POST', `segments/${segmentId}/contact/${contactId}/add`);
  }

  async removeFromSegment(segmentId: number, contactId: number): Promise<void> {
    await this.call('POST', `segments/${segmentId}/contact/${contactId}/remove`);
  }

  async addDoNotContact(contactId: number, reason: number, comments: string): Promise<void> {
    await this.call('POST', `contacts/${contactId}/dnc/email/add`, { reason, comments });
  }

  /**
   * Lifts an e-mail do-not-contact that is only an unsubscribe (reason 1). A bounce (2) or a manual block (3)
   * stays. @return true when it was lifted.
   */
  async liftUnsubscribe(contactId: number): Promise<boolean> {
    const r = await this.call('GET', `contacts/${contactId}`);
    const dnc = (Array.isArray(r?.contact?.doNotContact) ? r.contact.doNotContact : [])
      .filter((d: any) => String(d?.channel ?? 'email') === 'email');
    if (!dnc.length || dnc.some((d: any) => Number(d?.reason) !== DNC_UNSUBSCRIBED)) return false;
    await this.call('POST', `contacts/${contactId}/dnc/email/remove`);
    return true;
  }
  async removeTags(contactId: number, tags: string[]): Promise<void> {
    if (!tags.length) return;
    await this.call('PATCH', `contacts/${contactId}/edit`, { tags: tags.map(t => '-' + t) });
  }

  /** Segment id of an alias such as "iem-list-26" (cached for 10 minutes). */
  async segmentId(alias: string): Promise<number | null> {
    if (!this.segmentCache || Date.now() - this.segmentCache.at > 600_000) {
      const byAlias = new Map<string, number>();
      for (let start = 0; start < 5000; start += 200) {
        const r = await this.call('GET', `segments?limit=200&start=${start}&minimal=true`);
        const items = r?.lists ? Object.values(r.lists) as any[] : [];
        for (const s of items) if (s?.alias) byAlias.set(String(s.alias), Number(s.id));
        if (items.length < 200) break;
      }
      this.segmentCache = { at: Date.now(), byAlias };
    }
    return this.segmentCache.byAlias.get(alias) ?? null;
  }
}

/** One client per brand, from the environment; null when that brand is not configured. */
export function mauticClientFor(brand: Brand, env: Env = process.env, fetchImpl?: FetchLike): MauticClient | null {
  const cfg = mauticConfig(brand, env);
  return cfg ? new MauticClient(cfg, fetchImpl) : null;
}
