/**
 * Mailing-list operations on Mautic for the callers that used Interspire's xml.php, and the two legacy Interspire
 * URLs that write (unsubscribe.php, confirm.php), answered here for the email.* vhosts after the cutover.
 *
 * Legacy lookup: tools/mautic/legacy_maps.py writes legacy-<brand>.json from the final Interspire export, into
 * MAILING_LEGACY_DIR (default /app/data/mailing-legacy). Keys are SHA-256 of "<subscriberid>:<confirmcode>" (the M
 * and C of unsubscribe links) and of "<email>:<confirmcode>" (the E and C of confirm links), so a link only works
 * with the confirm code Interspire put in it, as before. The file holds addresses and is never in git.
 */
import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { Brand, DNC_UNSUBSCRIBED, MauticClient, mauticClientFor } from '../../infrastructure/mailing/MauticClient';

export interface LegacyLookup {
  brand: string;
  segments: Record<string, number>;
  u: Record<string, [string, number]>;
  c: Record<string, [string, number]>;
}

export type LegacyOutcome = 'done' | 'invalid' | 'unavailable';

/** Field aliases a caller may set (Mautic core fields and the iem_* fields of the import). */
const FIELD = /^(firstname|lastname|phone|mobile|city|zipcode|call_name|iem_[a-z0-9_]{1,21})$/;

export function cleanFields(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (!FIELD.test(k) || (typeof v !== 'string' && typeof v !== 'number')) continue;
    const s = String(v).trim().slice(0, 500);
    if (s) out[k] = s;
  }
  return out;
}

/** Tags a caller may add ("amode-customer", "pdf-lead-magnet"): lowercase slugs, at most 5; "source-*" is ours. */
export function cleanTags(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out = input.map(t => String(t ?? '').trim().toLowerCase())
    .filter(t => /^[a-z0-9][a-z0-9-]{0,39}$/.test(t) && !t.startsWith('source-'));
  return [...new Set(out)].slice(0, 5);
}
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export class MailingService {
  private readonly cache = new Map<Brand, { mtime: number; data: LegacyLookup }>();

  constructor(
    private readonly clients: (brand: Brand) => MauticClient | null = (b) => mauticClientFor(b),
    private readonly legacyDir = process.env.MAILING_LEGACY_DIR || '/app/data/mailing-legacy',
  ) {}

  /**
   * Adds (or updates) a contact and puts it on the segment of an imported Interspire list ("iem-list-<id>").
   * `resubscribe`: the person asked for it here and now (Hipno Online's own signup forms), so an earlier
   * unsubscribe (do-not-contact reason "unsubscribed") is lifted, as Interspire's reactivation did. A bounced
   * address stays do-not-contact.
   */
  async subscribe(brand: Brand, listId: number, email: string, fields: Record<string, string>, tags: string[] = [],
                  opts: { resubscribe?: boolean } = {}): Promise<number> {
    const m = this.client(brand);
    const contact = await m.upsertContact(email.trim().toLowerCase(), fields, tags);
    const seg = await m.segmentId(`iem-list-${listId}`);
    if (seg === null) throw new Error(`Mautic ${brand}: no segment iem-list-${listId}`);
    await m.addToSegment(seg, contact);
    if (opts.resubscribe) await m.liftUnsubscribe(contact);
    return contact;
  }
  /**
   * The person asked to stop (Hipno Online's account page and the native unsubscribe forms): do-not-contact
   * (unsubscribed, which is global by the owner's decision of 2026-11-29) and off the list's segment.
   * @return false when Mautic has no contact with that address (nothing to stop).
   */
  async unsubscribe(brand: Brand, listId: number, email: string, comment: string): Promise<boolean> {
    const m = this.client(brand);
    const id = await m.findContactId(email.trim().toLowerCase());
    if (id === null) return false;
    await m.addDoNotContact(id, DNC_UNSUBSCRIBED, comment);
    const seg = await m.segmentId(`iem-list-${listId}`);
    if (seg !== null) await m.removeFromSegment(seg, id).catch(() => undefined);
    return true;
  }

  /** unsubscribe.php?M=<subscriberid>&C=<confirmcode>&L=<list>: do-not-contact (unsubscribed) and off that segment. */
  async legacyUnsubscribe(brand: Brand, m: string, c: string, l?: string): Promise<{ outcome: LegacyOutcome; email?: string }> {
    if (!/^\d{1,10}$/.test(m ?? '') || !/^[A-Za-z0-9]{4,64}$/.test(c ?? '')) return { outcome: 'invalid' };
    const lookup = this.lookup(brand);
    if (!lookup) return { outcome: 'unavailable' };
    const hit = lookup.u[sha(`${m}:${c}`)];
    if (!hit) return { outcome: 'invalid' };
    const [email, listId] = hit;
    const client = this.client(brand);
    const id = await client.findContactId(email);
    if (id === null) return { outcome: 'done', email };   // never imported (or deleted): nothing to send to anyway
    await client.addDoNotContact(id, DNC_UNSUBSCRIBED, `Legacy Interspire unsubscribe link (list ${l && /^\d+$/.test(l) ? l : listId})`);
    const seg = lookup.segments[String(listId)];
    if (seg) await client.removeFromSegment(seg, id).catch(() => undefined);
    return { outcome: 'done', email };
  }

  /** confirm.php?E=<email>&C=<confirmcode>&L=<list>: confirms the pending subscription (segment, tag removed). */
  async legacyConfirm(brand: Brand, e: string, c: string): Promise<{ outcome: LegacyOutcome; email?: string }> {
    const email = (e ?? '').trim().toLowerCase();
    if (!email.includes('@') || email.length > 200 || !/^[A-Za-z0-9]{4,64}$/.test(c ?? '')) return { outcome: 'invalid' };
    const lookup = this.lookup(brand);
    if (!lookup) return { outcome: 'unavailable' };
    const hit = lookup.c[sha(`${email}:${c}`)];
    if (!hit) return { outcome: 'invalid' };
    const [, listId] = hit;
    const client = this.client(brand);
    const id = await client.findContactId(email);
    if (id === null) return { outcome: 'invalid' };
    const seg = lookup.segments[String(listId)];
    if (seg) await client.addToSegment(seg, id);
    await client.removeTags(id, [`iem-unconfirmed-${listId}`]);
    return { outcome: 'done', email };
  }

  private client(brand: Brand): MauticClient {
    const c = this.clients(brand);
    if (!c) throw new Error(`Mautic ${brand} is not configured (MAUTIC_${brand.toUpperCase()}_URL/USER/PASSWORD)`);
    return c;
  }

  lookup(brand: Brand): LegacyLookup | null {
    const file = join(this.legacyDir, `legacy-${brand}.json`);
    let mtime: number;
    try { mtime = statSync(file).mtimeMs; } catch { return null; }
    const hit = this.cache.get(brand);
    if (hit && hit.mtime === mtime) return hit.data;
    const data = JSON.parse(readFileSync(file, 'utf8')) as LegacyLookup;
    if (data.brand !== brand) throw new Error(`${file} is for ${data.brand}, not ${brand}`);
    this.cache.set(brand, { mtime, data });
    return data;
  }
}
