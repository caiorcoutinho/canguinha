// Código compartilhado entre o dashboard (navegador) e o servidor (bot do Telegram).
// Sem DOM nem Node: só funções puras. Datas são strings ISO 'YYYY-MM-DD' (dia local).

export const CATEGORY_PT = {
  'Groceries': 'Supermercado', 'Eating out': 'Restaurantes', 'Food and drinks': 'Alimentação', 'Food delivery': 'Delivery',
  'Taxi and ride-hailing': 'Táxi e apps', 'Transportation': 'Transporte', 'Gas stations': 'Combustível', 'Parking': 'Estacionamento',
  'Public transportation': 'Transporte público', 'Video streaming': 'Streaming de vídeo', 'Music streaming': 'Streaming de música',
  'Online shopping': 'Compras online', 'Shopping': 'Compras', 'Clothing': 'Vestuário', 'Electronics': 'Eletrônicos',
  'Pharmacy': 'Farmácia', 'Health': 'Saúde', 'Leisure': 'Lazer', 'Entertainment': 'Entretenimento', 'Travel': 'Viagem',
  'Salary': 'Salário', 'Income': 'Receitas', 'Rent': 'Aluguel', 'Housing': 'Moradia', 'Electricity': 'Energia', 'Water': 'Água',
  'Internet': 'Internet', 'Telecommunications': 'Telecom', 'Utilities': 'Contas da casa', 'Education': 'Educação',
  'Credit card payment': 'Pagamento de fatura', 'Same person transfer': 'Transferência própria', 'Transfers': 'Transferências',
  'Transfer - PIX': 'PIX', 'Transfer - TED': 'TED', 'Taxes': 'Impostos', 'Bank fees': 'Tarifas bancárias', 'Investments': 'Investimentos',
  'Services': 'Serviços', 'Digital services': 'Serviços digitais', 'Insurance': 'Seguros', 'Pets': 'Pets', 'Gym': 'Academia',
  'Accomodation': 'Hospedagem', 'Accommodation': 'Hospedagem', 'Donations': 'Doações', 'Healthcare': 'Saúde', 'Tolls and in vehicle payment': 'Pedágio e veículo',
  'Sem categoria': 'Sem categoria',
};

// ---------------------------------------------------------------- datas ISO
const D = (s) => new Date(`${s}T00:00:00Z`);
export const isoAddDays = (s, n) => { const d = D(s); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const daysBetween = (a, b) => Math.round((D(b) - D(a)) / 864e5);
export const weekStartIso = (s) => isoAddDays(s, -((D(s).getUTCDay() + 6) % 7)); // segunda-feira
// Soma meses mantendo o dia, limitado ao último do mês (31/01 + 1 = 28/02).
export function addMonths(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
}
// Primeira data `base` + k meses (k >= kMin) que não fica antes de `min`. Conta sempre a partir de `base`:
// somar mês a mês sobre a data já limitada perderia o dia 29–31 (31/01 → 28/02 → 28/03 em vez de 31/03).
export function monthlyOnOrAfter(base, min, kMin = 0) {
  let k = kMin, d = addMonths(base, k);
  while (d < min) d = addMonths(base, ++k);
  return d;
}

// ---------------------------------------------------------------- regras de categoria
// Chave da regra "aplicar a todas com esta descrição": a descrição sem datas, horários, parcelas e números longos
// ("PIX - ENVIADO 04/11 09:48 FULANO" → "pix - enviado fulano"). Usada pelo servidor, pelo painel e pelo bot.
export const ruleKey = (d) => String(d || '').toLowerCase()
  .replace(/\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/g, ' ') // datas e parcelas (04/11, 3/10)
  .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, ' ')        // horários
  .replace(/\b\d{6,}\b/g, ' ')                        // documentos, códigos
  .replace(/\bparc(ela)?\b\.?/g, ' ')
  .replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------- metas
export const WEEKS = 8;
// Movimentações internas (pagamento de fatura, transferência entre contas próprias): não são gasto.
export const INTERNAL = /credit card payment|same person transfer|pagamento de fatura|pagto\.? fatura|transfer[eê]ncia (entre contas|mesma titularidade|para poupan)/i;
export const PAYMENT = /credit card payment|pagamento (de )?fatura|pagto\.? fatura|pagamento recebido/i;

// Entrada no cartão que é pagamento de fatura (não estorno). Alguns bancos mandam como transferência
// ("PGTO. CASH AG. ...", "PGTO. QR CODE PIX ..."), então também vale descrição começando com "PGTO".
export const isCardPayment = (t) => t.direction === 'in'
  && (PAYMENT.test(t.category) || PAYMENT.test(t.description) || /^pgto\b/i.test(t.description || ''));

// Lançamentos do cartão que contam para metas, com valor líquido (compra +, estorno −). Pagamentos da fatura ficam de fora.
// Compras divididas com outras pessoas contam só a sua parte (`myAmount`).
// Valor líquido para você: compra + (só a sua parte, se dividida), estorno − (só a sua parte, se a compra era dividida).
export const myNet = (t) => (t.direction === 'out' ? 1 : -1) * (t.myAmount ?? t.amount);
export function spendItems(tx, accountId) {
  return tx
    .filter((t) => t.accountId === accountId && !isCardPayment(t))
    .map((t) => ({ id: t.id, date: t.date, net: myNet(t), out: t.direction === 'out' }));
}

// Gasto por semana (seg–dom) nas últimas WEEKS semanas; a última é a atual.
export function weeklySpend(items, today) {
  const start0 = isoAddDays(weekStartIso(today), -7 * (WEEKS - 1));
  const weeks = Array.from({ length: WEEKS }, (_, i) => ({ start: isoAddDays(start0, 7 * i), spent: 0, count: 0 }));
  for (const t of items) {
    const w = weeks.find((x) => x.start === weekStartIso(t.date));
    if (!w) continue;
    w.spent += t.net;
    if (t.out) w.count++;
  }
  return weeks;
}

// Parcelas que ainda vão cair na fatura aberta (só a sua parte) e até quando o ciclo vai. `card` no formato de /api/bills.
export function committedInstallments(card) {
  const up = card?.open?.upcoming || [];
  return { committed: up.reduce((s, u) => s + (u.myAmount ?? u.amount), 0), end: card?.open?.closeDate || null, count: up.length };
}

// Ritmo de uma meta: as parcelas previstas (`reserved`) já estão comprometidas desde o início do período, e o resto
// da meta se espalha igual pelos dias. Fica acima do ritmo quando o lançado por dia passa do que sobra da meta por dia;
// ter muitas parcelas no começo do ciclo não conta como gasto do dia. `expected` = onde o gasto deveria estar hoje.
function pace(posted, reserved, goal, elapsed, days) {
  const avgDaily = posted / elapsed + reserved / days, goalDaily = goal / days;
  return { avgDaily, goalDaily, ahead: avgDaily > goalDaily, expected: reserved + ((goal - reserved) * elapsed) / days };
}

// `card` (opcional): as parcelas que ainda vão cair no ciclo entram na semana, divididas igualmente pelos dias
// de hoje até o fechamento; a semana leva a parte de hoje até domingo. As já lançadas contam no dia em que caíram.
export function weekStatus(items, goal, today, card) {
  if (!goal) return null;
  const cur = weeklySpend(items, today).at(-1);
  const { committed, end } = committedInstallments(card);
  const sunday = isoAddDays(cur.start, 6);
  let installments = 0;
  if (committed > 0 && end && end >= today) {
    const until = sunday < end ? sunday : end;
    installments = committed * (daysBetween(today, until) + 1) / (daysBetween(today, end) + 1);
  }
  const posted = Math.max(0, cur.spent), spent = posted + installments;
  const elapsed = Math.min(7, daysBetween(cur.start, today) + 1); // seg..hoje
  const daysLeft = 7 - elapsed + 1;                                // hoje..dom
  return {
    goal, spent, pct: (spent / goal) * 100, start: cur.start, end: isoAddDays(cur.start, 6), count: cur.count, elapsed, daysLeft,
    remaining: goal - spent, ...pace(posted, installments, goal, elapsed, 7), installments, posted,
  };
}

// Fatura de cada lançamento: id da fatura, 'open' (aberta) ou null (fatura que saiu do histórico). Servidor e bot usam esta.
// `linked`: o banco informa billId (vem do servidor, calculado com o histórico inteiro). Sem billId = ainda não faturada → aberta.
// billId que as faturas não trazem e data depois do penúltimo fechamento: é a aberta (o banco já etiqueta compras dela, até as
// feitas antes do fechamento que só entraram depois). Mais antiga que isso: fatura que saiu do histórico, fica de fora.
// Sem vínculo: pela janela de fechamento.
export function billResolver(bills, linked) {
  const ids = new Set(bills.map((b) => b.id));
  const windows = bills.filter((b) => b.closeDate).sort((a, b) => a.closeDate.localeCompare(b.closeDate));
  const lastClose = windows.at(-1)?.closeDate ?? null, prevClose = windows.at(-2)?.closeDate ?? '';
  if (linked) return (t) => (!t.billId || (!ids.has(t.billId) && t.date > prevClose) ? 'open' : ids.has(t.billId) ? t.billId : null);
  return (t) => (lastClose && t.date <= lastClose ? (windows.find((b) => t.date <= b.closeDate)?.id ?? null) : 'open');
}

// Ciclo atual = dia seguinte ao último fechamento (ou o dia da primeira despesa da fatura aberta, se for antes: compra
// que entrou depois do fechamento) até o fechamento estimado da fatura aberta.
// `card` = { bills: [{ closeDate }], open: { closeDate, firstDate } } (formato de /api/bills).
export function cycleWindow(card, today) {
  const lastClose = card.bills.map((b) => b.closeDate).filter(Boolean).sort().at(-1);
  if (lastClose && card.open?.closeDate) {
    const after = isoAddDays(lastClose, 1), first = card.open.firstDate;
    return { start: first && first < after ? first : after, end: card.open.closeDate, lastClose, estimated: true };
  }
  const first = `${today.slice(0, 7)}-01`;
  const nextMonth = isoAddDays(first, 32).slice(0, 7);
  return { start: first, end: isoAddDays(`${nextMonth}-01`, -1), fallback: true };
}

// Lançamentos do ciclo: entre as datas dele, menos os de antes do fechamento que ficaram na fatura fechada.
export function cycleItems(card, win, items) {
  const late = new Set(win.fallback ? [] : card.open?.late || []); // da fatura aberta, com data até o fechamento
  return items.filter((t) => t.date >= win.start && t.date <= win.end && (!win.lastClose || t.date > win.lastClose || late.has(t.id)));
}

export function monthStatus(card, goal, items, today) {
  if (!goal) return null;
  const win = cycleWindow(card, today);
  const total = daysBetween(win.start, win.end) + 1;
  const elapsed = Math.min(total, Math.max(1, daysBetween(win.start, today) + 1)); // inclui hoje
  const daysLeft = Math.max(1, daysBetween(today, win.end) + 1);                    // inclui hoje
  const tx = cycleItems(card, win, items);
  const posted = Math.max(0, tx.reduce((s, t) => s + t.net, 0));
  const upcoming = win.fallback ? [] : (card.open?.upcoming || []);
  const committed = upcoming.reduce((s, u) => s + (u.myAmount ?? u.amount), 0); // parcelas que ainda vão cair neste ciclo (só a sua parte)
  const spent = posted + committed;
  const remaining = goal - spent;
  const perDay = Math.max(0, remaining) / daysLeft;
  // até domingo, sem passar do fim do ciclo
  const sunday = isoAddDays(weekStartIso(today), 6);
  const weekEnd = sunday < win.end ? sunday : win.end;
  const weekDays = daysBetween(today, weekEnd) + 1;
  // Orçamento da semana pela meta mensal, congelado no início da semana (segunda, ou início do ciclo):
  // o valor por dia daquele dia × dias da semana no ciclo. O que não se gasta fica na semana, em vez de
  // ser diluído pelo resto do ciclo (o que faria o número cair a cada dia sem gasto).
  const ws = weekStartIso(today) > win.start ? weekStartIso(today) : win.start;
  const before = Math.max(0, tx.filter((t) => t.date < ws).reduce((s, t) => s + t.net, 0));
  const weekBudget = (Math.max(0, goal - before - committed) / (daysBetween(ws, win.end) + 1)) * (daysBetween(ws, weekEnd) + 1);
  const weekSpent = Math.max(0, tx.filter((t) => t.date >= ws && t.date <= today).reduce((s, t) => s + t.net, 0));
  return {
    goal, ...win, total, elapsed, daysLeft, spent, remaining, perDay,
    perWeek: Math.max(0, remaining) * Math.min(1, 7 / daysLeft),
    untilSunday: Math.min(weekBudget - weekSpent, Math.max(0, remaining)), weekDays, weekBudget, weekSpent, weekStart: ws,
    projected: committed + (posted / elapsed) * total,
    posted, committed, upcoming,
    ...pace(posted, committed, goal, elapsed, total),
    pct: (spent / goal) * 100,
    tx,
  };
}

// Quanto ainda pode gastar hoje: o que sobra da meta sem contar o gasto de hoje, dividido pelos dias que faltam (com hoje).
export function todayAllowance(items, today, { week, month }) {
  const spentToday = items.filter((t) => t.date === today).reduce((s, t) => s + t.net, 0);
  const res = { spentToday, count: items.filter((t) => t.date === today && t.out).length };
  if (week) res.week = Math.max(0, week.goal - (week.spent - spentToday)) / week.daysLeft;
  if (month) res.month = Math.max(0, month.goal - (month.spent - spentToday)) / month.daysLeft;
  return res;
}

// ---------------------------------------------------------------- textos
const SMALL = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'em', 'a', 'o']);
// "LEAO DE OURO" → "Leao de Ouro"; siglas curtas sem vogal (PF, MP) ficam em maiúsculas.
export const titleCase = (s) => String(s || '').toLowerCase().split(' ').map((w, i) => {
  if (i && SMALL.has(w)) return w;
  if (/^[a-z]{2,3}$/.test(w) && !/[aeiouy]/.test(w)) return w.toUpperCase();
  if (/^[a-z]\/[a-z]$/.test(w)) return w.toUpperCase(); // S/A, C/C
  return w.replace(/[a-zà-ÿ]/, (c) => c.toUpperCase());
}).join(' ');

const PARC = /\bPARC(?:ELA)?\s*\d{1,2}\s*\/\s*\d{1,2}\b/i;
// Descrição legível para mensagens: sem cidade/país do formato de cartão (23 + 13 caracteres + " BR"),
// sem "PARC 01/03" e sem data/hora/documento de Pix e compras no débito.
export function tidyDescription(d) {
  const orig = String(d || '').trim();
  let s = orig, m, prefix = '';
  if ((m = new RegExp(`^(.*?)\\s*${PARC.source}.*\\sBR$`, 'i').exec(s))) s = m[1];   // "LOJA PARC 01/03 CIDADE BR"
  else if ((m = /^(.{23})([A-Za-z .'-]{13}) BR$/.exec(s))) s = m[1];                 // "LOJA (23) CIDADE (13) BR"
  s = s.replace(PARC, ' ').replace(/\s+BR$/, '');
  if ((m = /^PIX\s*-\s*(ENVIADO|RECEBIDO|AGEND\w*)\s+(\d{2}\/\d{2}\s+)?(\d{2}:\d{2}\s+)?(\d{6,}\s+)?/i.exec(s))) {
    prefix = `Pix ${/^agend/i.test(m[1]) ? 'agendado' : m[1].toLowerCase()} · `; s = s.slice(m[0].length);
  } else if ((m = /^COMPRA C\/CARTAO\s+(\d{2}\/\d{2}\s+)?(\d{2}:\d{2}\s+)?/i.exec(s))) {
    prefix = 'Débito · '; s = s.slice(m[0].length);
  }
  s = titleCase(s.replace(/\s+/g, ' ').replace(/[\s\-–·*]+$/, '').trim());
  return s ? prefix + s : orig;
}

// Saldo da pessoa por fatura (billMonth = mês de vencimento; '' = fora de fatura, ex.: conta corrente).
// Pagamento com fatura abate aquela fatura (o que sobrar vai para as outras); sem fatura, quita as mais antigas primeiro.
// items: [{ billMonth, amount }] (estorno negativo), payments: [{ billMonth, amount }] → [{ month, owed, paid, balance }], mais nova primeiro.
export function personBills(items, payments) {
  const r2 = (v) => Math.round(v * 100) / 100;
  const by = new Map();
  const get = (k) => by.get(k) || by.set(k, { month: k, owed: 0, paid: 0 }).get(k);
  for (const x of items) get(x.billMonth || '').owed += x.amount;
  let free = 0;
  for (const x of payments) {
    if (!x.billMonth) { free += x.amount; continue; }
    const b = get(x.billMonth);
    const use = Math.min(x.amount, Math.max(0, b.owed - b.paid));
    b.paid += use;
    free += x.amount - use;
  }
  const list = [...by.values()].sort((a, b) => a.month.localeCompare(b.month));
  for (const b of list) {
    const use = Math.min(free, Math.max(0, b.owed - b.paid));
    b.paid += use;
    free -= use;
  }
  if (free > 0.004 && list.length) list.at(-1).paid += free; // pagou a mais: crédito na mais nova
  return list.map((b) => ({ month: b.month, owed: r2(b.owed), paid: r2(b.paid), balance: r2(b.owed - b.paid) })).reverse();
}
