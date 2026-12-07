// Compras parceladas: a Pluggy manda cada parcela como um lançamento solto, sem id da compra.
// A "etiqueta" (purchaseKey) junta as parcelas da mesma compra: conta + data da compra + nº de parcelas + descrição
// sem o "PARC 01/03". Divisões com pessoas e categorias por compra ficam gravadas por ela ("purchase:<etiqueta>").
import { daysBetween, isCardPayment, ruleKey } from '../public/shared.js';

// Descrição sem o marcador de parcela ("LOJA PARC 02/10 CIDADE BR" → "LOJA CIDADE BR").
export const stripInstallment = (d) => String(d || '').replace(/\s*(parc(ela)?\.?\s*)?\d{1,2}\s*\/\s*\d{1,2}\s*/gi, ' ').replace(/\s+/g, ' ').trim();

// Mantém códigos longos da descrição: dois pedidos no mesmo dia ("AMAZON 1234567" e "AMAZON 7654321") são compras diferentes.
export const purchaseKey = (accountId, purchaseDate, totalInstallments, description) =>
  [accountId, purchaseDate || '', totalInstallments, stripInstallment(description).toLowerCase()].join('|');

// Etiqueta antiga (até 11/2026): usava ruleKey, que apaga códigos longos e juntava pedidos diferentes. Só para a migração.
const legacyPurchaseKey = (accountId, purchaseDate, totalInstallments, description) =>
  [accountId, purchaseDate || '', totalInstallments, ruleKey(description)].join('|');

// Antiga → novas, a partir das parcelas gravadas. `list`: transações normalizadas (com accountId e purchaseKey).
// Uma antiga pode virar várias novas (pedidos que a antiga juntava): a divisão é copiada para todas, como valia antes.
export function purchaseKeyChanges(list) {
  const map = new Map();
  for (const t of list) {
    if (!t.purchaseKey) continue;
    const old = legacyPurchaseKey(t.accountId, t.purchaseDate, t.totalInstallments, t.description);
    if (old === t.purchaseKey) continue;
    if (!map.has(old)) map.set(old, new Set());
    map.get(old).add(t.purchaseKey);
  }
  return new Map([...map].map(([k, v]) => [`purchase:${k}`, [...v].map((x) => `purchase:${x}`)]));
}

// Roda uma vez (marcada em settings): renomeia as divisões e categorias por compra gravadas com a etiqueta antiga.
export async function migratePurchaseKeys(store, normalize, log = console) {
  const DONE = 'migration:purchase_key_v2';
  if (await store.getSetting(DONE)) return;
  const list = (await store.listInstallmentTransactions()).map(({ accountId, raw }) => normalize(raw, accountId));
  const moved = await store.renamePurchaseTargets(purchaseKeyChanges(list));
  await store.setSetting(DONE, new Date().toISOString());
  log.log(`[migração] etiqueta das compras parceladas: ${moved.shares} divisão(ões) e ${moved.categories} categoria(s) atualizadas`);
}

// Estorno → compra estornada (Map id do estorno → compra), para devolver às pessoas a parte delas.
// Compra = saída da mesma conta, mesma descrição (sem parcela), até 120 dias antes e de valor ≥ ao estorno.
// Valor igual: a mais recente ainda não usada; estorno parcial: só se houver uma única candidata. Senão, sem vínculo.
export function refundLinks(tx) {
  const key = (t) => `${t.accountId}|${ruleKey(stripInstallment(t.description))}`;
  const outs = new Map();
  for (const t of tx) if (t.direction === 'out' && t.id) (outs.get(key(t)) || outs.set(key(t), []).get(key(t))).push(t);
  const used = new Set();
  const links = new Map();
  const refunds = tx.filter((t) => t.direction === 'in' && t.id && !isCardPayment(t)).sort((a, b) => a.date.localeCompare(b.date));
  for (const r of refunds) {
    const c = (outs.get(key(r)) || []).filter((t) => !used.has(t.id) && t.date <= r.date && daysBetween(t.date, r.date) <= 120 && t.amount >= r.amount - 0.004)
      .sort((a, b) => b.date.localeCompare(a.date));
    const hit = c.find((t) => Math.abs(t.amount - r.amount) < 0.005) || (c.length === 1 ? c[0] : null);
    if (hit) { used.add(hit.id); links.set(r.id, hit); }
  }
  return links;
}
