/**
 * Callers that may use only some routes of ContractAPI. Internal-call authentication (InternalAuth.ts) says who is
 * calling; this narrows what a low-trust caller may call. The Hipnoticus WordPress site gets a caller token so it never
 * holds Mautic credentials, but WordPress is a large attack surface: its token is good for POST /mailing/subscribe
 * and POST /mailing/staff-notice (always to the staff address, never a caller-chosen one) and nothing else.
 */
import { CALLER_PROP, matches } from './InternalAuth';

export const CALLER_ROUTE_LIMITS: Record<string, string[]> = {
  // POST /mailing/staff-notice: the signup forms' staff notices in the Hipnoticus e-mail layout (fixed recipient)
  'hipnoticus-site': ['POST /mailing/subscribe', 'POST /mailing/staff-notice'],
  // Amode's identity service relays the lead and sign-up pages of amode.hipnoticus.com.br
  'amode': ['POST /mailing/subscribe'],
};

export function allowedForCaller(caller: string | undefined, method: string, target: string,
                                 limits: Record<string, string[]> = CALLER_ROUTE_LIMITS): boolean {
  const rules = caller ? limits[caller.toLowerCase()] : undefined;
  if (!rules) return true;
  let path = target.split('?')[0].toLowerCase();
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return rules.some(r => {
    const [m, p] = r.split(/\s+/, 2);
    return (m === '*' || m.toUpperCase() === method.toUpperCase()) && matches(p.toLowerCase(), path);
  });
}

/** Express middleware, registered right after internalAuthMiddleware. */
export function callerRoutesMiddleware(limits: Record<string, string[]> = CALLER_ROUTE_LIMITS,
                                       log: (msg: string) => void = (m) => console.warn(m)) {
  return (req: any, res: any, next: () => void) => {
    const caller: string | undefined = req[CALLER_PROP];
    const target: string = req.originalUrl || req.url || '/';
    if (allowedForCaller(caller, req.method || 'GET', target, limits)) return next();
    log(`caller-routes refused caller=${caller} path=${req.method} ${target.split('?')[0]}`);
    res.statusCode = 403;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'caller_route_not_allowed' }));
  };
}
