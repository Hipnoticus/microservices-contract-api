/**
 * Plain-language description of an audited request, for the Logs pages of Moses and ControleWeb (one source, so both
 * say the same). First match wins; {1}, {2} are the regex groups.
 *
 * Who acted changes the wording (owner, 2026-12-04): a client using the client area must never read like a staff
 * action. "GET /customer-service/customers/609" by client 609 is "Consultou o próprio perfil", not "Consultou
 * cliente"; staff rules below are only for staff (and the system). Anything not listed falls back to a generic
 * "Consultou / Alterou / Excluiu ... (service)", with "na área do cliente" for clients.
 */
type Rule = [string, RegExp, string];

const SERVICES: Record<string, string> = {
  'contract-service': 'Contratos/Admin', 'customer-service': 'Clientes', 'user-service': 'Equipe', 'session-service': 'Sessões',
  'questionnaire-service': 'Questionários', 'hypnotic-material-service': 'Materiais', 'watermark-service': 'Downloads',
  'issue-service': 'Maneiras', 'email-service': 'E-mail', 'chat-service': 'Chat', 'customer-address-service': 'Endereços',
  'video-service': 'Sala de sessão', 'notification-service': 'Notificações', 'schedule-service': 'Agenda',
  'hypnotic-material-historic-access-service': 'Histórico de acessos', 'hypnotic-material-historic-download-service': 'Histórico de downloads',
  'cms-service': 'Conteúdo', 'leads-service': 'Leads', 'coupon-service': 'Cupons', 'nfe-service': 'NFS-e',
};

/** Shared by everyone: logins, sessions, password recovery, technical checks. */
const COMMON: Rule[] = [
  ['POST', /^\/customer-service\/customers\/login\/direct/, 'Acesso direto (cliente)'],
  ['POST', /^\/customer-service\/customers\/login\/google/, 'Login com Google (cliente)'],
  ['POST', /^\/customer-service\/customers\/login/, 'Login do cliente'],
  ['POST', /^\/user-service\/users\/login\/direct/, 'Acesso direto (equipe)'],
  ['POST', /^\/user-service\/users\/login\/google/, 'Login com Google (equipe)'],
  ['POST', /^\/user-service\/users\/login\/refresh\/revoke/, 'Saiu (login salvo encerrado)'],
  ['POST', /^\/user-service\/users\/login\/refresh/, 'Renovou a sessão (login salvo)'],
  ['POST', /^\/user-service\/users\/login/, 'Login da equipe'],
  ['POST', /\/refresh/, 'Renovou a sessão'],
  ['POST', /\/logout/, 'Saiu'],
  ['POST', /forgot-password|password-reset|reset-password/, 'Recuperação de senha'],
  ['GET', /\/observability-check$/, 'Verificação técnica (página de status)'],
];

/** A client in the client area (Moses, the app): their own data. SELF:own||other picks by whether the id is theirs. */
const CUSTOMER: Rule[] = [
  ['GET', /^\/customer-service\/customers\/(\d+)$/i, 'SELF:Consultou o próprio perfil||Consultou o perfil do cliente #{1}'],
  ['PUT', /^\/customer-service\/customers\/(\d+)$/i, 'SELF:Alterou os próprios dados||Alterou os dados do cliente #{1}'],
  ['DELETE', /^\/customer-service\/customers\/(\d+)$/i, 'SELF:Excluiu a própria conta||Excluiu o cliente #{1}'],
  ['GET', /^\/customer-service\/customers\/?$/i, 'Consultou o próprio perfil'],
  ['GET', /^\/customer-address-service\/addresses/, 'Consultou os próprios endereços'],
  ['POST', /^\/customer-address-service\/addresses/, 'Adicionou um endereço'],
  ['PUT', /^\/customer-address-service\/addresses\/(\d+)/, 'Alterou o próprio endereço #{1}'],
  ['DELETE', /^\/customer-address-service\/addresses\/(\d+)/, 'Excluiu o próprio endereço #{1}'],
  ['POST', /^\/notification-service\/devices\/test/, 'Testou as notificações'],
  ['POST', /^\/notification-service\/devices/, 'Ativou as notificações neste aparelho'],
  ['DELETE', /^\/notification-service\/devices/, 'Desativou as notificações neste aparelho'],
  ['POST', /^\/(?:video-service|contract-service\/video)\/sessions\/(\d+)\/token/, 'Entrou na sala da sessão #{1}'],
  ['GET', /^\/video-service\/sessions\/(\d+)\/token/, 'Entrou na sala da sessão #{1}'],
  ['POST', /^\/video-service\/sessions\/(\d+)\/consent/, 'Respondeu à autorização de gravação da sessão #{1}'],
  ['GET', /^\/video-service\/sessions\/(\d+)\/recordings/, 'Viu as gravações da sessão #{1}'],
  ['GET', /^\/video-service\/sessions\/(\d+)\/materials/, 'Viu os materiais da sessão #{1}'],
  ['POST', /^\/hypnotic-material-service\/hypnotic-materials\/(\d+)\/play/, 'Ouviu o material #{1}'],
  ['GET', /^\/hypnotic-material-service\/hypnotic-materials\/(stream|download|redirect)\/(\d+)/, 'Ouviu/baixou o material #{2}'],
  ['POST', /^\/hypnotic-material-historic-access-service\//, 'Registrou acesso a um material'],
  ['GET', /^\/hypnotic-material-historic-access-service\//, 'Consultou o próprio histórico de acessos'],
  ['GET', /^\/hypnotic-material-historic-download-service\//, 'Consultou o próprio histórico de downloads'],
  ['POST', /^\/watermark-service\/downloads/, 'Baixou um material'],
  ['GET', /^\/watermark-service\/.*download/, 'Consultou os próprios downloads'],
  ['GET', /^\/contract-service\/orders\/customer\/\d+/i, 'Consultou os próprios pedidos'],
  ['GET', /^\/contract-service\/orders\/(\d+)/i, 'Consultou o próprio pedido #{1}'],
  ['POST', /^\/contract-service\/orders$/i, 'Fez um pedido (Contratar)'],
  ['POST', /^\/contract-service\/payments\/process/, 'Pagou um pedido'],
  ['GET', /^\/contract-service\/payments\/boleto-pdf/, 'Baixou o próprio boleto'],
  ['PUT', /^\/contract-service\/cards\/\d+\/default/, 'Escolheu o cartão principal'],
  ['DELETE', /^\/contract-service\/cards\/\d+/, 'Removeu um cartão salvo'],
  ['GET', /^\/contract-service\/treatments\/(\d+)\/sessions/, 'Consultou as sessões do próprio tratamento #{1}'],
  ['GET', /^\/schedule-service\/treatments\/customer\/\d+/, 'Consultou os próprios tratamentos'],
  ['GET', /^\/session-service\/sessions(\/my|\/\d+)?$/, 'Consultou as próprias sessões'],
  ['GET', /^\/questionnaire-service\/requests\/customer\/\d+/, 'Consultou os próprios questionários'],
  ['GET', /^\/questionnaire-service\/results\//, 'Viu o resultado de um questionário'],
  ['GET', /^\/questionnaire-service\/requests\/[^/]+/, 'Abriu um questionário'],
  ['GET', /^\/questionnaire-service\/questionnaires/, 'Consultou os questionários disponíveis'],
  ['POST', /^\/questionnaire-service\/answers\/submit/, 'Respondeu uma pergunta de questionário'],
  ['POST', /^\/questionnaire-service\/diagnostic\/([^/]+)\/submit/, 'Concluiu o questionário {1}'],
  ['POST', /^\/chat-service\/history/, 'Enviou mensagem ao terapeuta'],
  ['GET', /^\/chat-service\/history/, 'Abriu o chat com o terapeuta'],
  ['POST', /^\/email-service\/send/, 'Enviou um e-mail pelo site'],
  ['POST', /^\/coupon-service\//, 'Usou um cupom'],
];

/** Staff (ControleWeb, the Moses admin) and the system. */
const STAFF: Rule[] = [
  ['POST', /^\/customer-service\/customers\/customer$/, 'Cadastrou cliente'],
  ['GET', /^\/customer-service\/customers\/(\d+)$/i, 'Consultou o cliente #{1}'],
  ['PUT', /^\/customer-service\/customers\/(\d+)$/i, 'Alterou os dados do cliente #{1}'],
  ['DELETE', /^\/customer-service\/customers\/(\d+)$/i, 'Bloqueou o cliente #{1}'],
  ['PUT', /\/admin\/customers\/(\d+)\/group/, 'Mudou o grupo de acesso do cliente #{1}'],
  ['PUT', /\/admin\/customers\/(\d+)\/main-goal/, 'Mudou o objetivo prioritário do cliente #{1}'],
  ['PUT', /\/admin\/customers\/(\d+)\/password/, 'Definiu nova senha para o cliente #{1}'],
  ['PUT', /\/admin\/customers\/(\d+)\/blocked/, 'Bloqueou/desbloqueou o cliente #{1}'],
  ['POST', /\/admin\/customers\/(\d+)\/material/, 'Enviou material hipnótico ao cliente #{1}'],
  ['POST', /\/admin\/customers\/(\d+)\/addresses/, 'Adicionou endereço ao cliente #{1}'],
  ['PUT', /\/admin\/addresses\/(\d+)\/main/, 'Mudou o endereço principal (#{1})'],
  ['PUT', /\/admin\/addresses\/(\d+)/, 'Alterou o endereço #{1}'],
  ['DELETE', /\/admin\/addresses\/(\d+)/, 'Excluiu o endereço #{1}'],
  ['GET', /\/admin\/customers\/(\d+)\/overview/, 'Abriu a ficha do cliente #{1}'],
  ['GET', /\/admin\/customers$/, 'Pesquisou clientes'],
  ['POST', /\/admin\/sessions\/(\d+)\/confirmation-email/, 'Enviou a confirmação da sessão #{1}'],
  ['POST', /\/admin\/schedule\/(\d+)\/confirm/, 'Confirmou a reserva #{1}'],
  ['POST', /\/admin\/sessions$/, 'Agendou sessão'],
  ['PUT', /\/admin\/sessions\/(\d+)/, 'Alterou a sessão #{1}'],
  ['PATCH', /\/admin\/sessions\/(\d+)\/content/, 'Salvou o conteúdo da sessão #{1}'],
  ['DELETE', /\/admin\/sessions\/(\d+)/, 'Excluiu a sessão #{1}'],
  ['GET', /\/admin\/sessions\/(\d+)/, 'Abriu a sessão #{1}'],
  ['GET', /\/admin\/calendar$/, 'Consultou a agenda'],
  ['POST', /^\/contract-service\/orders$/, 'Fez um pedido (Contratar)'],
  ['POST', /^\/contract-service\/payments\/process/, 'Pagou um pedido'],
  ['POST', /^\/contract-service\/payments\/confirm\/(\d+)/, 'Confirmou o pagamento do pedido #{1}'],
  ['PUT', /\/admin\/orders\/(\d+)\/status/, 'Mudou o status do pedido #{1}'],
  ['POST', /^\/contract-service\/leads\/register/, 'Deixou contato (lead)'],
  ['POST', /^\/questionnaire-service\/answers\/submit/, 'Respondeu uma pergunta de questionário'],
  ['POST', /^\/questionnaire-service\/diagnostic\/([^/]+)\/submit/, 'Concluiu o questionário {1}'],
  ['POST', /\/admin\/questionnaire-requests$/, 'Solicitou questionário'],
  ['PUT', /\/admin\/questionnaire-requests\/(\d+)/, 'Mudou o status da solicitação #{1}'],
  ['DELETE', /\/admin\/questionnaire-requests\/(\d+)/, 'Removeu a solicitação #{1}'],
  ['GET', /\/admin\/questionnaire-requests\/(\d+)\/answers/, 'Viu as respostas da solicitação #{1}'],
  ['POST', /\/admin\/questionnaires$/, 'Criou questionário'],
  ['PUT', /\/admin\/questionnaires\/(\d+)\/order/, 'Reordenou as perguntas do questionário #{1}'],
  ['POST', /\/admin\/questionnaires\/(\d+)\/questions/, 'Adicionou pergunta ao questionário #{1}'],
  ['PUT', /\/admin\/questionnaire-questions\/(\d+)/, 'Alterou a pergunta #{1}'],
  ['DELETE', /\/admin\/questionnaire-questions\/(\d+)/, 'Removeu a pergunta #{1}'],
  ['POST', /\/admin\/questionnaire-scales/, 'Criou escala de respostas'],
  ['PUT', /\/admin\/questionnaires\/(\d+)/, 'Alterou o questionário #{1}'],
  ['GET', /^\/watermark-service\/.*download/, 'Baixou material'],
  ['GET', /^\/hypnotic-material-service\/hypnotic-materials\/(stream|download|redirect)\/(\d+)/, 'Ouviu/baixou o material #{2}'],
  ['POST', /\/admin\/treatments$/, 'Criou tratamento'],
  ['PUT', /\/admin\/treatments\/(\d+)/, 'Alterou o tratamento #{1}'],
  ['DELETE', /\/admin\/treatments\/(\d+)/, 'Excluiu o tratamento #{1}'],
  ['POST', /\/admin\/config$/, 'Criou configuração'],
  ['PUT', /\/admin\/config\/(\d+)/, 'Alterou a configuração #{1}'],
  ['POST', /\/admin\/payment-methods/, 'Criou forma de pagamento'],
  ['PUT', /\/admin\/payment-methods\/(\d+)/, 'Alterou a forma de pagamento #{1}'],
  ['POST', /\/admin\/testimonials$/, 'Criou depoimento'],
  ['PUT', /\/admin\/testimonials\/(\d+)/, 'Alterou o depoimento #{1}'],
  ['DELETE', /\/admin\/testimonials\/(\d+)/, 'Excluiu o depoimento #{1}'],
  ['POST', /\/admin\/news$/, 'Criou notícia'],
  ['PUT', /\/admin\/news\/(\d+)/, 'Alterou a notícia #{1}'],
  ['DELETE', /\/admin\/news\/(\d+)/, 'Excluiu a notícia #{1}'],
  ['POST', /\/admin\/contents$/, 'Criou página de conteúdo'],
  ['PUT', /\/admin\/contents\/(\d+)/, 'Alterou a página de conteúdo #{1}'],
  ['DELETE', /\/admin\/contents\/(\d+)/, 'Excluiu a página de conteúdo #{1}'],
  ['DELETE', /\/admin\/leads\/(\w+)\/(\d+)/, 'Excluiu o lead #{2}'],
  ['POST', /\/admin\/products$/, 'Criou produto'],
  ['PUT', /\/admin\/products\/(\d+)/, 'Alterou o produto #{1}'],
  ['DELETE', /\/admin\/products\/(\d+)/, 'Excluiu o produto #{1}'],
  ['POST', /^\/contract-service\/nfse$/, 'Criou rascunho de NFS-e'],
  ['POST', /^\/contract-service\/nfse\/(\d+)\/issue/, 'Emitiu a NFS-e #{1}'],
  ['POST', /^\/contract-service\/nfse\/(\d+)\/cancel/, 'Cancelou a NFS-e #{1}'],
  ['DELETE', /\/admin\/nfse\/(\d+)/, 'Excluiu o rascunho de NFS-e #{1}'],
  ['PUT', /^\/contract-service\/nfse\/config\/(.+)/, 'Alterou a configuração de NFS-e {1}'],
  ['PUT', /\/admin\/audit-retention/, 'Alterou a retenção dos logs'],
  ['POST', /^\/user-service\/users\/me\/token/, 'Atualizou as próprias permissões'],
  ['PATCH', /^\/user-service\/users\/me$/, 'Alterou os próprios dados (equipe)'],
  ['POST', /^\/user-service\/users\/?$/, 'Criou usuário da equipe'],
  ['PATCH', /^\/user-service\/users\/(\d+)$/, 'Alterou o usuário #{1}'],
  ['DELETE', /^\/user-service\/users\/(\d+)$/, 'Excluiu o usuário #{1}'],
  ['PUT', /^\/user-service\/users\/(\d+)\/permissions/, 'Mudou as permissões do usuário #{1}'],
  ['POST', /^\/user-service\/users\/modules$/, 'Criou módulo'],
  ['PUT', /^\/user-service\/users\/modules\/(\d+)/, 'Alterou o módulo #{1}'],
  ['DELETE', /^\/user-service\/users\/modules\/(\d+)/, 'Excluiu o módulo #{1}'],
  ['POST', /^\/issue-service\//, 'Criou/alterou maneira'],
  ['PUT', /^\/issue-service\//, 'Alterou maneira'],
  ['DELETE', /^\/issue-service\//, 'Excluiu maneira'],
  ['POST', /^\/email-service\/send/, 'Enviou e-mail'],
  ['POST', /^\/chat-service\/guest\/session/, 'Visitante abriu o chat'],
  ['POST', /^\/chat-service\/history\/mark-read\/(-?\d+)/, 'Leu as mensagens do cliente #{1}'],
  ['POST', /^\/chat-service\/history$/, 'Respondeu no chat'],
];

function apply(rules: Rule[], method: string, path: string, actorId: number | null): string | null {
  for (const [rm, rx, text] of rules) {
    if (rm !== method) continue;
    const g = path.match(rx);
    if (!g) continue;
    let t = text;
    // SELF:A||B: A when the id in the path is the actor's own, B otherwise
    if (t.startsWith('SELF:')) {
      const [own, other] = t.slice(5).split('||');
      t = actorId != null && Number(g[1]) === actorId ? own : other;
    }
    return t.replace(/\{(\d)\}/g, (_, i) => g[Number(i)] ?? '');
  }
  return null;
}

export function describeAudit(method: string, path: string, actorType?: string | null, actorId?: number | null): string {
  const m = String(method || '').toUpperCase();
  const p = String(path || '');
  const id = actorId == null ? null : Number(actorId);
  const common = apply(COMMON, m, p, id);
  if (common) return common;
  const customer = actorType === 'customer' || actorType === 'guest';
  const specific = apply(customer ? CUSTOMER : STAFF, m, p, id);
  if (specific) return specific;
  const svc = SERVICES[p.split('/')[1]] || p.split('/')[1] || '';
  const verb = m === 'GET' ? 'Consultou' : m === 'DELETE' ? 'Excluiu' : m === 'POST' ? 'Criou/enviou' : 'Alterou';
  return customer ? `${verb} · ${svc} (área do cliente)` : `${verb} · ${svc}`;
}

export function serviceLabel(service: string | null): string { return (service && SERVICES[service]) || service || ''; }
