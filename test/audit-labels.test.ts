import { describe, expect, test } from 'bun:test';
import { describeAudit } from '../src/application/admin/AuditLabels';
import { withLabels } from '../src/application/admin/AuditService';

// Owner, 2026-12-04: a client's actions in the Logs read as the client's own, never as staff actions.
describe('audit labels by actor', () => {
  test('client looking at their own profile', () => {
    expect(describeAudit('GET', '/customer-service/customers/609', 'customer', 609)).toBe('Consultou o próprio perfil');
    expect(describeAudit('GET', '/customer-service/Customers/44', 'customer', 44)).toBe('Consultou o próprio perfil');
    expect(describeAudit('PUT', '/customer-service/customers/43', 'customer', 43)).toBe('Alterou os próprios dados');
  });
  test('staff on the same paths keeps the staff wording', () => {
    expect(describeAudit('GET', '/customer-service/customers/609', 'user', 1)).toBe('Consultou o cliente #609');
    expect(describeAudit('DELETE', '/customer-service/customers/609', 'user', 1)).toBe('Bloqueou o cliente #609');
  });
  test('client actions of the client area', () => {
    expect(describeAudit('POST', '/video-service/sessions/2672/token', 'customer', 43)).toBe('Entrou na sala da sessão #2672');
    expect(describeAudit('POST', '/hypnotic-material-service/hypnotic-materials/6/play', 'customer', 43)).toBe('Ouviu o material #6');
    expect(describeAudit('POST', '/notification-service/devices', 'customer', 43)).toBe('Ativou as notificações neste aparelho');
    expect(describeAudit('GET', '/contract-service/Orders/customer/44', 'customer', 44)).toBe('Consultou os próprios pedidos');
  });
  test('logins are the same for everyone', () => {
    expect(describeAudit('POST', '/customer-service/customers/login/google', 'customer', 609)).toBe('Login com Google (cliente)');
    expect(describeAudit('POST', '/user-service/users/login/refresh', 'anonymous', null)).toBe('Renovou a sessão (login salvo)');
  });
  test('unknown client path says it was the client area', () => {
    expect(describeAudit('GET', '/foo-service/x', 'customer', 1)).toBe('Consultou · foo-service (área do cliente)');
  });
  test('who acted shows the client id and name', () => {
    const a = withLabels({ actorType: 'customer', actorId: 609, actorName: 'Almir', actorCustomerName: 'Almir Carlos', method: 'GET', path: '/customer-service/customers/609' });
    expect(a.actorDisplay).toBe('Cliente #609 · Almir Carlos');
    expect(a.description).toBe('Consultou o próprio perfil');
    expect(withLabels({ actorType: 'user', actorId: 1, actorName: 'henrique', method: 'GET', path: '/x' }).actorDisplay).toBe('Equipe #1 · henrique');
  });
});
