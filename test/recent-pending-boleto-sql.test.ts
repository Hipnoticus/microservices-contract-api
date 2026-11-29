import { describe, expect, test } from 'bun:test';
import { Sequelize } from 'sequelize';
// @ts-ignore internal helper Sequelize uses for named replacements
import { injectReplacements } from 'sequelize/lib/utils/sql';
import { RECENT_PENDING_BOLETO_SQL, recentPendingBoletoReplacements } from '../src/infrastructure/persistence/repositories/SequelizeOrderRepository';
// The Banco Inter webhook bolepix-PIX fallback query must reach SQL Server with every replacement filled in.
describe('recentPendingBoletoOrderIds SQL', () => {
  const dialect = (new Sequelize({ dialect: 'mssql', logging: false }) as any).dialect;
  test('all named replacements are substituted (no ":" left)', () => {
    const sql = injectReplacements(RECENT_PENDING_BOLETO_SQL, dialect, recentPendingBoletoReplacements(3, 20));
    expect(sql).toContain('TOP (20)');
    expect(sql).toContain('DATEADD(day, -3, GETDATE())');
    expect(sql).not.toContain(':');
  });
  test('days is always a non-positive integer offset', () => {
    expect(recentPendingBoletoReplacements(7, 50)).toEqual({ minusDays: -7, limit: 50 });
    expect(recentPendingBoletoReplacements(-2, 0)).toEqual({ minusDays: -2, limit: 1 });
  });
});
