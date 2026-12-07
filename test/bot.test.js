import { test } from 'node:test';
import assert from 'node:assert/strict';
import { botCommands } from '../lib/bot.js';

test('/maria: reconhece pelo nome e calcula o saldo uma vez só', async () => {
  let summaries = 0;
  const people = [{ id: 'p1', name: 'Maria' }, { id: 'p2', name: 'Ana Clara' }];
  const cmds = botCommands({
    today: () => '2026-11-26',
    listPeople: async () => people,
    listBills: async () => [],
    peopleSummary: async () => { summaries++; return people.map((p) => ({ ...p, owed: 10, paid: 0, balance: 10, items: [], payments: [] })); },
  });
  const cmd = await cmds.resolve('maria');
  assert.equal(summaries, 0); // reconhecer o comando não lê transações
  assert.match(await cmd.run(''), /A pagar: <b>R\$\s10,00<\/b>/);
  assert.equal(summaries, 1);
  assert.equal(await cmds.resolve('ninguem'), null);
  assert.deepEqual((await cmds.menu()).filter((c) => !['resumo', 'diaria', 'semana', 'mes', 'fatura', 'parcelas', 'saldo', 'pessoas', 'pessoa', 'ajuda'].includes(c.command)).map((c) => c.command), ['maria', 'ana_clara']);
  assert.ok(await cmds.resolve('ana')); // atalho: única Ana
  assert.equal(summaries, 1); // o menu também não
});

test('/maria dez: só as despesas das faturas que vencem no mês', async () => {
  const people = [{ id: 'p1', name: 'Ana Clara' }];
  const item = (id, amount) => ({ id, date: '2026-11-10', description: `compra ${id}`, total: amount * 2, amount });
  const cmds = botCommands({
    today: () => '2026-11-26',
    listPeople: async () => people,
    listBills: async () => [{ account: { id: 'c1' }, bills: [{ id: 'b11', dueDate: '2026-11-05' }], open: { dueDate: '2026-12-05' },
      // 3x de 40 dividida com Ana (20 por parcela): 2/3 prevista na aberta (dez), 3/3 em jan; outra compra não dividida
      installments: { purchases: [
        { description: 'LOJA', rawDescription: 'LOJA PARC 02/03', purchaseDate: '2026-10-01', amount: 40, next: 2, totalInstallments: 3, left: 2, offset: 0, shares: [{ personId: 'p1', amount: 20 }] },
        { description: 'OUTRA', amount: 99, next: 2, totalInstallments: 3, left: 2, offset: 0 },
      ] } }],
    billTransactions: async (_, billId) => (billId === 'open' ? [{ id: 't2' }] : [{ id: 't1' }]),
    peopleSummary: async () => people.map((p) => ({ ...p, owed: 30, paid: 0, balance: 30, items: [item('t1', 10), item('t2', 20)], payments: [] })),
  });
  const cmd = await cmds.resolve('ana');
  const dez = await cmd.run('dez');
  assert.match(dez, /fatura de dezembro\/2026/);
  assert.match(dez, /compra t2/i);
  assert.doesNotMatch(dez, /compra t1/i);
  assert.match(dez, /Loja 2\/3 · R\$\s20,00 <i>de R\$\s40,00<\/i> <i>\(prevista\)/);
  assert.match(dez, /Total: <b>R\$\s40,00/); // 20 lançada + 20 prevista
  assert.doesNotMatch(dez, /outra/i);
  const jan = await cmd.run('jan');
  assert.match(jan, /Loja 3\/3/);
  assert.doesNotMatch(jan, /compra t2/i);
  assert.doesNotMatch(await cmd.run('11'), /prevista/);
  assert.match(await cmd.run('11'), /compra t1/i);
  assert.match(await cmds.commands.find((c) => c.name === 'pessoa').run('ana clara 11'), /Total: <b>R\$\s10,00/);
  assert.match(await cmds.commands.find((c) => c.name === 'pessoa').run('ana clara tudo'), /A pagar/);
  assert.match(await cmd.run('xyz'), /Mês inválido/);
  // sem mês: só a fatura aberta (a de novembro já fechou), com o saldo de tudo
  const open = await cmd.run('');
  assert.match(open, /A pagar: <b>R\$\s50,00<\/b> \(R\$\s30,00 \+ R\$\s20,00 previsto\)/);
  assert.match(open, /compra t2/i);
  assert.doesNotMatch(open, /compra t1/i);
  assert.match(open, /Fatura aberta<\/b> · R\$\s40,00/);
  assert.match(open, /Loja 2\/3 .*prevista/);
  assert.match(open, /\/ana_clara out/);
  assert.match(await cmd.run('tudo'), /compra t1/i);
  assert.match(await cmd.run('tudo'), /\(R\$\s30,00 \+ R\$\s20,00 previsto\)/);
});

test('/luli pagou nov: registra o que falta da fatura; /luli mostra as fechadas em aberto; mês sem ano é o recente', async () => {
  const people = [{ id: 'p1', name: 'Luli' }];
  const paid = [];
  const item = (id, amount) => ({ id, date: '2026-11-01', description: `compra ${id}`, total: amount, amount });
  const bills = () => [
    { month: '2026-12', owed: 20, paid: 0, balance: 20 },
    { month: '2026-11', owed: 30, paid: paid.reduce((s, x) => s + x.amount, 0), balance: 30 - paid.reduce((s, x) => s + x.amount, 0) },
  ];
  const cmds = botCommands({
    today: () => '2026-12-07',
    listPeople: async () => people,
    listBills: async () => [{ account: { id: 'c1' }, bills: [{ id: 'b11', dueDate: '2026-11-05' }], open: { dueDate: '2026-12-15' } }],
    billTransactions: async (_, billId) => (billId === 'open' ? [{ id: 't2' }] : [{ id: 't1' }]),
    peopleSummary: async () => people.map((p) => {
      const b = bills();
      const balance = b.reduce((s, x) => s + x.balance, 0);
      return { ...p, owed: 50, paid: 50 - balance, balance, items: [item('t1', 30), item('t2', 20)], payments: paid, bills: b };
    }),
    addPayment: async (personId, x) => { paid.push({ personId, ...x }); },
  });
  const luli = await cmds.resolve('luli');
  const open = await luli.run('');
  assert.match(open, /A pagar: <b>R\$\s50,00/);
  assert.match(open, /Faltam pagar<\/b>\nFatura de novembro\/2026 · R\$\s30,00 · \/luli pagou nov/);
  assert.match(open, /Fatura aberta<\/b> · R\$\s20,00/);
  assert.match(await luli.run('nov'), /fatura de novembro\/2026[\s\S]*A receber: <b>R\$\s30,00/); // nov = 2026, não 2027
  const ok = await luli.run('pagou nov');
  assert.deepEqual(paid, [{ personId: 'p1', amount: 30, billMonth: '2026-11' }]);
  assert.match(ok, /Recebido <b>R\$\s30,00<\/b>[\s\S]*Ainda a pagar: <b>R\$\s20,00/);
  assert.match(await luli.run('pagou nov'), /já está paga/);
  assert.match(await luli.run('nov'), /<b>Paga<\/b> ✅/);
  assert.doesNotMatch(await luli.run(''), /Faltam pagar/);
  assert.match(await luli.run('pagou'), /Diga a fatura/);
  assert.equal(paid.length, 1);
});
