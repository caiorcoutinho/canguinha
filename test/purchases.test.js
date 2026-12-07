import { test } from 'node:test';
import assert from 'node:assert/strict';
import { purchaseKey, purchaseKeyChanges, refundLinks } from '../lib/purchases.js';

const tx = (description, n, extra = {}) => ({
  accountId: 'acc1', purchaseDate: '2026-10-03', totalInstallments: 3, installmentNumber: n, description,
  purchaseKey: purchaseKey('acc1', '2026-10-03', 3, description), ...extra,
});

test('as parcelas da mesma compra têm a mesma etiqueta', () => {
  assert.equal(tx('TENIS LOJA X PARC 01/03 SALVADOR BR', 1).purchaseKey, tx('TENIS LOJA X PARC 02/03 SALVADOR BR', 2).purchaseKey);
});

test('dois pedidos no mesmo dia com códigos diferentes são compras diferentes', () => {
  assert.notEqual(tx('AMAZON 1234567 PARC 01/03', 1).purchaseKey, tx('AMAZON 7654321 PARC 01/03', 1).purchaseKey);
});

test('migração: etiqueta antiga que juntava dois pedidos vira as duas novas', () => {
  const changes = purchaseKeyChanges([tx('AMAZON 1234567 PARC 01/03', 1), tx('AMAZON 7654321 PARC 01/03', 1)]);
  assert.deepEqual([...changes], [[
    'purchase:acc1|2026-10-03|3|amazon',
    ['purchase:acc1|2026-10-03|3|amazon 1234567', 'purchase:acc1|2026-10-03|3|amazon 7654321'],
  ]]);
});

test('migração: etiqueta que não mudou fica de fora', () => {
  assert.equal(purchaseKeyChanges([tx('LEAO DE OURO PARC 01/03 SALVADOR BR', 1)]).size, 0);
});

test('estorno: liga à compra de mesma descrição; valor igual pega a mais recente, parcial só com candidata única', () => {
  const t = (id, direction, date, amount, description, accountId = 'c1') => ({ id, direction, date, amount, description, accountId });
  const links = refundLinks([
    t('p1', 'out', '2026-11-29', 58.88, 'Ingresso com RIO DE JAN BR'),
    t('r1', 'in', '2026-11-30', 58.88, 'Ingresso com RIO DE JAN BR'),
    t('u1', 'out', '2026-11-01', 20, 'UBER TRIP'), t('u2', 'out', '2026-11-10', 20, 'UBER TRIP'),
    t('r2', 'in', '2026-11-12', 20, 'UBER TRIP'), // igual: a mais recente (u2)
    t('r3', 'in', '2026-11-13', 5, 'UBER TRIP'),  // parcial: sobrou só u1 → u1
    t('r4', 'in', '2026-11-14', 5, 'UBER TRIP'),  // nenhuma sobrando
    t('x1', 'out', '2026-11-01', 30, 'LOJA'), t('x2', 'out', '2026-11-02', 30, 'LOJA'),
    t('r5', 'in', '2026-11-03', 10, 'LOJA'),      // parcial ambíguo → sem vínculo
    t('r6', 'in', '2026-11-30', 58.88, 'Ingresso com RIO DE JAN BR', 'c2'), // outra conta
    t('pg', 'in', '2026-11-30', 100, 'PGTO. CASH AG. 1602'),
  ]);
  assert.deepEqual(Object.fromEntries([...links].map(([k, v]) => [k, v.id])), { r1: 'p1', r2: 'u2', r3: 'u1' });
});
