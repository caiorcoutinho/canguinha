// Persistência do app (Postgres): conexões (items) adicionadas pela tela, metas por cartão, categorias, pessoas
// e o histórico de contas, transações e faturas vindo da Pluggy.
import pg from 'pg';

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS items (
     id          text PRIMARY KEY,
     created_at  timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS goals (
     account_id  text PRIMARY KEY,
     weekly      double precision CHECK (weekly > 0),
     monthly     double precision CHECK (monthly > 0),
     updated_at  timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS accounts (
     id          text PRIMARY KEY,
     item_id     text NOT NULL,
     kind        text NOT NULL,
     data        jsonb NOT NULL,          -- conta normalizada (o que o app usa)
     raw         jsonb NOT NULL,          -- resposta original da Pluggy
     updated_at  timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS transactions (
     id            text PRIMARY KEY,
     account_id    text NOT NULL,
     date_local    date NOT NULL,         -- dia no fuso do app (America/Sao_Paulo)
     occurred_at   timestamptz,
     amount        double precision,
     type          text,
     status        text,
     description   text,
     category      text,
     bill_id       text,
     raw           jsonb NOT NULL,
     first_seen_at timestamptz NOT NULL DEFAULT now(),
     updated_at    timestamptz NOT NULL DEFAULT now(),
     removed_at    timestamptz             -- sumiu da Pluggy (ex.: pendente que virou outra); nunca apagamos
   )`,
  `CREATE INDEX IF NOT EXISTS transactions_account_date ON transactions (account_id, date_local)`,
  `CREATE TABLE IF NOT EXISTS bills (
     id            text PRIMARY KEY,
     account_id    text NOT NULL,
     due_date      date,
     close_date    date,
     total         double precision,
     raw           jsonb NOT NULL,
     first_seen_at timestamptz NOT NULL DEFAULT now(),
     updated_at    timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS bills_account ON bills (account_id)`,
  `CREATE TABLE IF NOT EXISTS sync_runs (
     id          bigserial PRIMARY KEY,
     started_at  timestamptz NOT NULL,
     finished_at timestamptz NOT NULL DEFAULT now(),
     trigger     text NOT NULL,
     accounts    int NOT NULL DEFAULT 0,
     fetched     int NOT NULL DEFAULT 0,
     inserted    int NOT NULL DEFAULT 0,
     updated     int NOT NULL DEFAULT 0,
     removed     int NOT NULL DEFAULT 0,
     error       text
   )`,
  `CREATE TABLE IF NOT EXISTS settings (
     key         text PRIMARY KEY,
     value       text NOT NULL,
     updated_at  timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS webhook_events (
     id           bigserial PRIMARY KEY,
     received_at  timestamptz NOT NULL DEFAULT now(),
     event        text,
     item_id      text,
     account_id   text,
     payload      jsonb NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS webhook_events_received ON webhook_events (received_at DESC)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash   text PRIMARY KEY,         -- sha256 do token do cookie; o token em si não é guardado
     email        text NOT NULL,
     name         text,
     picture      text,
     created_at   timestamptz NOT NULL DEFAULT now(),
     expires_at   timestamptz NOT NULL
   )`,
  // categorias criadas pelo usuário; nas transações aparecem como "custom:<id>"
  `CREATE TABLE IF NOT EXISTS categories (
     id          text PRIMARY KEY,
     name        text NOT NULL,
     created_at  timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS categories_name ON categories (lower(name))`,
  // categoria escolhida à mão para uma transação (custom:<id> ou uma categoria da Pluggy)
  `CREATE TABLE IF NOT EXISTS tx_categories (
     transaction_id text PRIMARY KEY,
     category       text NOT NULL,
     updated_at     timestamptz NOT NULL DEFAULT now()
   )`,
  // regra: toda transação com esta descrição (normalizada, sem "parcela x/y") vai para a categoria
  `CREATE TABLE IF NOT EXISTS category_rules (
     id          bigserial PRIMARY KEY,
     match       text NOT NULL UNIQUE,
     category    text NOT NULL,
     created_at  timestamptz NOT NULL DEFAULT now()
   )`,
  // pessoas que passam despesas no seu cartão/conta
  `CREATE TABLE IF NOT EXISTS people (
     id          text PRIMARY KEY,
     name        text NOT NULL,
     created_at  timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS people_name ON people (lower(name))`,
  // parte de uma despesa que é de outra pessoa. target = "tx:<id da transação>" ou
  // "purchase:<chave da compra parcelada>" (vale para todas as parcelas, proporcional a base_amount)
  `CREATE TABLE IF NOT EXISTS expense_shares (
     target       text NOT NULL,
     person_id    text NOT NULL REFERENCES people(id) ON DELETE CASCADE,
     amount       double precision NOT NULL CHECK (amount > 0),
     base_amount  double precision NOT NULL CHECK (base_amount > 0),
     created_at   timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (target, person_id)
   )`,
  // pagamentos que a pessoa te fez (abatem o que ela deve)
  `CREATE TABLE IF NOT EXISTS person_payments (
     id          bigserial PRIMARY KEY,
     person_id   text NOT NULL REFERENCES people(id) ON DELETE CASCADE,
     date        date NOT NULL,
     amount      double precision NOT NULL CHECK (amount > 0),
     note        text,
     created_at  timestamptz NOT NULL DEFAULT now()
   )`,
  // perguntas do bot do Telegram: despesa nova sem categoria → o usuário aceita a da Pluggy ou escolhe outra (vira regra)
  `CREATE TABLE IF NOT EXISTS telegram_prompts (
     id           bigserial PRIMARY KEY,
     match        text NOT NULL,                -- chave da regra (descrição normalizada)
     tx_id        text NOT NULL,
     description  text NOT NULL,
     category     text,                         -- categoria da Pluggy
     body         text NOT NULL,                -- texto (HTML) da pergunta
     messages     jsonb NOT NULL DEFAULT '[]',  -- [{chatId, messageId}]
     chosen       text,
     created_at   timestamptz NOT NULL DEFAULT now(),
     answered_at  timestamptz
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS telegram_prompts_open ON telegram_prompts (match) WHERE answered_at IS NULL`,
  // fatura (mês de vencimento, 'YYYY-MM') que o pagamento quita; vazio = abate as mais antigas
  `ALTER TABLE person_payments ADD COLUMN IF NOT EXISTS bill_month text`,
];

export class DuplicateError extends Error {}


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function createStore({ databaseUrl }) {
  if (!databaseUrl) throw new Error('DATABASE_URL não definida: o Canguinha precisa de Postgres (use docker compose up).');
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 5 });
  pool.on('error', (err) => console.error('[postgres]', err.message));

  for (let attempt = 1; ; attempt++) {
    try { await pool.query('SELECT 1'); break; } catch (err) {
      if (attempt >= 30 || err.code === 'ERR_INVALID_URL') throw new Error(`Postgres indisponível: ${err.message}`);
      console.log(`Aguardando Postgres (${attempt}): ${err.code || ''} ${err.message}`);
      await sleep(1000);
    }
  }
  for (const sql of MIGRATIONS) await pool.query(sql);

  return {
    // ---- histórico
    async saveAccounts(list) {
      if (!list.length) return;
      await pool.query(
        `INSERT INTO accounts (id, item_id, kind, data, raw)
         SELECT x.id, x.item_id, x.kind, x.data, x.raw FROM jsonb_to_recordset($1::jsonb) AS x(id text, item_id text, kind text, data jsonb, raw jsonb)
         ON CONFLICT (id) DO UPDATE SET item_id = EXCLUDED.item_id, kind = EXCLUDED.kind, data = EXCLUDED.data, raw = EXCLUDED.raw, updated_at = now()`,
        [JSON.stringify(list)]);
    },
    async getAccounts(itemId) {
      return (await pool.query('SELECT data FROM accounts WHERE item_id = $1 ORDER BY id', [itemId])).rows.map((r) => r.data);
    },

    // rows: [{ id, date_local, occurred_at, amount, type, status, description, category, bill_id, raw }]
    // scope: { from?, to? } — período que a Pluggy devolveu por completo (para detectar removidas)
    async saveTransactions(accountId, rows, scope = {}) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const up = rows.length ? (await client.query(
          `INSERT INTO transactions (id, account_id, date_local, occurred_at, amount, type, status, description, category, bill_id, raw)
           SELECT x.id, $1, x.date_local, x.occurred_at, x.amount, x.type, x.status, x.description, x.category, x.bill_id, x.raw
           FROM jsonb_to_recordset($2::jsonb) AS x(id text, date_local date, occurred_at timestamptz, amount double precision, type text,
                                                  status text, description text, category text, bill_id text, raw jsonb)
           ON CONFLICT (id) DO UPDATE SET
             account_id = EXCLUDED.account_id, date_local = EXCLUDED.date_local, occurred_at = EXCLUDED.occurred_at,
             amount = EXCLUDED.amount, type = EXCLUDED.type, status = EXCLUDED.status, description = EXCLUDED.description,
             category = EXCLUDED.category, bill_id = EXCLUDED.bill_id, raw = EXCLUDED.raw, updated_at = now(), removed_at = NULL
           WHERE transactions.raw IS DISTINCT FROM EXCLUDED.raw OR transactions.removed_at IS NOT NULL
           RETURNING id, (xmax = 0) AS inserted`,
          [accountId, JSON.stringify(rows)])).rows : [];
        // Some da Pluggy dentro do período coberto → marca removida. Antes da transação mais antiga que a Pluggy
        // devolveu, só pendentes (o resto pode ser histórico que a Pluggy já não guarda).
        const oldest = rows.reduce((m, r) => (!m || r.date_local < m ? r.date_local : m), null);
        const removed = (await client.query(
          `UPDATE transactions SET removed_at = now()
           WHERE account_id = $1 AND removed_at IS NULL AND NOT (id = ANY($2::text[]))
             AND ($3::date IS NULL OR date_local >= $3) AND ($4::date IS NULL OR date_local <= $4)
             AND (status = 'PENDING' OR ($5::date IS NOT NULL AND date_local >= $5))`,
          [accountId, rows.map((r) => r.id), scope.from ?? null, scope.to ?? null, oldest])).rowCount;
        // Pendente que virou outro lançamento (id novo): divisão e categoria passam para o novo, se ele for o único
        // da conta com o mesmo valor, até 5 dias de diferença e ainda sem divisão/categoria.
        const moves = (await client.query(
          `SELECT g.id AS old, min(n.id) AS new FROM transactions g
           JOIN transactions n ON n.account_id = g.account_id AND n.id <> g.id AND n.removed_at IS NULL
                              AND n.amount = g.amount AND abs(n.date_local - g.date_local) <= 5
           WHERE g.account_id = $1 AND g.status = 'PENDING' AND g.removed_at IS NOT NULL
             AND (EXISTS (SELECT 1 FROM expense_shares WHERE target = 'tx:' || g.id) OR EXISTS (SELECT 1 FROM tx_categories WHERE transaction_id = g.id))
             AND NOT EXISTS (SELECT 1 FROM expense_shares WHERE target = 'tx:' || n.id)
             AND NOT EXISTS (SELECT 1 FROM tx_categories WHERE transaction_id = n.id)
           GROUP BY g.id HAVING count(*) = 1`, [accountId])).rows;
        for (const m of moves) {
          await client.query(`UPDATE expense_shares SET target = $2 WHERE target = $1`, [`tx:${m.old}`, `tx:${m.new}`]);
          await client.query(`UPDATE tx_categories SET transaction_id = $2 WHERE transaction_id = $1`, [m.old, m.new]);
        }
        await client.query('COMMIT');
        const insertedIds = up.filter((r) => r.inserted).map((r) => r.id);
        const inserted = insertedIds.length;
        return { fetched: rows.length, inserted, updated: up.length - inserted, removed, relinked: moves.length, insertedIds };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    // normalizeTransaction precisa do tipo da conta (kind)
    async getTransaction(id) {
      const { rows } = await pool.query(
        `SELECT t.account_id, a.kind, t.raw FROM transactions t JOIN accounts a ON a.id = t.account_id
         WHERE t.id = $1 AND t.removed_at IS NULL`, [id]);
      return rows[0] ? { accountId: rows[0].account_id, kind: rows[0].kind, raw: rows[0].raw } : null;
    },
    async getTransactions(accountId, from, to) {
      const { rows } = await pool.query(
        `SELECT raw FROM transactions
         WHERE account_id = $1 AND removed_at IS NULL AND ($2::date IS NULL OR date_local >= $2) AND ($3::date IS NULL OR date_local <= $3)
         ORDER BY date_local DESC, occurred_at DESC NULLS LAST`,
        [accountId, from ?? null, to ?? null]);
      return rows.map((r) => r.raw);
    },

    async saveBills(accountId, raws) {
      if (!raws.length) return;
      await pool.query(
        `INSERT INTO bills (id, account_id, due_date, close_date, total, raw)
         SELECT x->>'id', $1, (x->>'dueDate')::timestamptz::date, (x->>'billClosingDate')::timestamptz::date, (x->>'totalAmount')::double precision, x
         FROM jsonb_array_elements($2::jsonb) AS x
         ON CONFLICT (id) DO UPDATE SET due_date = EXCLUDED.due_date, close_date = EXCLUDED.close_date, total = EXCLUDED.total,
           raw = EXCLUDED.raw, updated_at = now()
         WHERE bills.raw IS DISTINCT FROM EXCLUDED.raw`,
        [accountId, JSON.stringify(raws)]);
    },
    // parcelas (de qualquer época, inclusive removidas): base da migração das etiquetas de compra
    async listInstallmentTransactions() {
      const { rows } = await pool.query(`SELECT account_id, raw FROM transactions WHERE raw->'creditCardMetadata' ? 'totalInstallments'`);
      return rows.filter((r) => r.raw.creditCardMetadata.totalInstallments > 1).map((r) => ({ accountId: r.account_id, raw: r.raw }));
    },
    // changes: Map("purchase:<antiga>" → ["purchase:<nova>", ...]). Copia divisões e categorias para as novas e apaga a antiga.
    async renamePurchaseTargets(changes) {
      const client = await pool.connect();
      const moved = { shares: 0, categories: 0 };
      try {
        await client.query('BEGIN');
        for (const [old, news] of changes) {
          for (const n of news) {
            await client.query(`INSERT INTO expense_shares (target, person_id, amount, base_amount, created_at)
                                SELECT $2, person_id, amount, base_amount, created_at FROM expense_shares WHERE target = $1 ON CONFLICT DO NOTHING`, [old, n]);
            await client.query(`INSERT INTO tx_categories (transaction_id, category, updated_at)
                                SELECT $2, category, updated_at FROM tx_categories WHERE transaction_id = $1 ON CONFLICT DO NOTHING`, [old, n]);
          }
          moved.shares += (await client.query('DELETE FROM expense_shares WHERE target = $1', [old])).rowCount;
          moved.categories += (await client.query('DELETE FROM tx_categories WHERE transaction_id = $1', [old])).rowCount;
        }
        await client.query('COMMIT');
        return moved;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async getBills(accountId) {
      return (await pool.query('SELECT raw FROM bills WHERE account_id = $1 ORDER BY due_date DESC', [accountId])).rows.map((r) => r.raw);
    },

    async createSession(hash, user, expiresAt) {
      await pool.query('INSERT INTO sessions (token_hash, email, name, picture, expires_at) VALUES ($1, $2, $3, $4, $5)',
        [hash, user.email, user.name, user.picture, expiresAt]);
    },
    async getSession(hash) {
      return (await pool.query('SELECT email, name, picture FROM sessions WHERE token_hash = $1 AND expires_at > now()', [hash])).rows[0] || null;
    },
    async deleteSession(hash) { await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hash]); },
    async purgeSessions() { await pool.query('DELETE FROM sessions WHERE expires_at <= now()'); },

    // ---- categorias
    async listCategories() {
      return (await pool.query('SELECT id, name FROM categories ORDER BY lower(name)')).rows;
    },
    async createCategory(id, name) {
      try { await pool.query('INSERT INTO categories (id, name) VALUES ($1, $2)', [id, name]); }
      catch (err) { if (err.code === '23505') throw new DuplicateError('Já existe uma categoria com esse nome'); throw err; }
      return { id, name };
    },
    async renameCategory(id, name) {
      try { return (await pool.query('UPDATE categories SET name = $2 WHERE id = $1', [id, name])).rowCount > 0; }
      catch (err) { if (err.code === '23505') throw new DuplicateError('Já existe uma categoria com esse nome'); throw err; }
    },
    // apaga a categoria e tudo que apontava para ela (as transações voltam à categoria da Pluggy)
    async deleteCategory(id) {
      const key = `custom:${id}`;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM tx_categories WHERE category = $1', [key]);
        await client.query('DELETE FROM category_rules WHERE category = $1', [key]);
        const n = (await client.query('DELETE FROM categories WHERE id = $1', [id])).rowCount;
        await client.query('COMMIT');
        return n > 0;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async getCategoryState() {
      const [o, r] = await Promise.all([
        pool.query('SELECT transaction_id, category FROM tx_categories'),
        pool.query('SELECT id, match, category FROM category_rules ORDER BY match'),
      ]);
      return { overrides: Object.fromEntries(o.rows.map((x) => [x.transaction_id, x.category])), rules: r.rows.map((x) => ({ ...x, id: Number(x.id) })) };
    },
    async setTxCategory(txId, category) {
      if (category == null) await pool.query('DELETE FROM tx_categories WHERE transaction_id = $1', [txId]);
      else await pool.query(
        `INSERT INTO tx_categories (transaction_id, category) VALUES ($1, $2)
         ON CONFLICT (transaction_id) DO UPDATE SET category = EXCLUDED.category, updated_at = now()`, [txId, category]);
    },
    async setRule(match, category) {
      if (category == null) await pool.query('DELETE FROM category_rules WHERE match = $1', [match]);
      else await pool.query(
        'INSERT INTO category_rules (match, category) VALUES ($1, $2) ON CONFLICT (match) DO UPDATE SET category = EXCLUDED.category', [match, category]);
    },
    async deleteRule(id) {
      return (await pool.query('DELETE FROM category_rules WHERE id = $1', [id])).rowCount > 0;
    },

    // ---- pessoas e despesas divididas
    async listPeople() {
      return (await pool.query('SELECT id, name FROM people ORDER BY lower(name)')).rows;
    },
    async createPerson(id, name) {
      try { await pool.query('INSERT INTO people (id, name) VALUES ($1, $2)', [id, name]); }
      catch (err) { if (err.code === '23505') throw new DuplicateError('Já existe uma pessoa com esse nome'); throw err; }
      return { id, name };
    },
    async renamePerson(id, name) {
      try { return (await pool.query('UPDATE people SET name = $2 WHERE id = $1', [id, name])).rowCount > 0; }
      catch (err) { if (err.code === '23505') throw new DuplicateError('Já existe uma pessoa com esse nome'); throw err; }
    },
    async deletePerson(id) { // divisões e pagamentos saem junto (ON DELETE CASCADE)
      return (await pool.query('DELETE FROM people WHERE id = $1', [id])).rowCount > 0;
    },
    async getShares() {
      const { rows } = await pool.query('SELECT target, person_id, amount, base_amount FROM expense_shares');
      return rows.map((r) => ({ target: r.target, personId: r.person_id, amount: r.amount, baseAmount: r.base_amount }));
    },
    // substitui as divisões de um alvo; lista vazia remove
    async setShares(target, list) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM expense_shares WHERE target = $1', [target]);
        for (const x of list) {
          await client.query('INSERT INTO expense_shares (target, person_id, amount, base_amount) VALUES ($1, $2, $3, $4)', [target, x.personId, x.amount, x.baseAmount]);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async listPayments() {
      const { rows } = await pool.query(`SELECT id, person_id, to_char(date, 'YYYY-MM-DD') AS date, amount, note, bill_month FROM person_payments ORDER BY date DESC, id DESC`);
      return rows.map((r) => ({ id: Number(r.id), personId: r.person_id, date: r.date, amount: r.amount, note: r.note, billMonth: r.bill_month }));
    },
    async addPayment(personId, date, amount, note, billMonth = null) {
      return Number((await pool.query('INSERT INTO person_payments (person_id, date, amount, note, bill_month) VALUES ($1, $2, $3, $4, $5) RETURNING id', [personId, date, amount, note, billMonth])).rows[0].id);
    },
    async deletePayment(id) {
      return (await pool.query('DELETE FROM person_payments WHERE id = $1', [id])).rowCount > 0;
    },

    async getSetting(key) {
      return (await pool.query('SELECT value FROM settings WHERE key = $1', [key])).rows[0]?.value ?? null;
    },
    async setSetting(key, value) {
      await pool.query(`INSERT INTO settings (key, value) VALUES ($1, $2)
                        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, value]);
    },
    async logWebhook(e) {
      await pool.query('INSERT INTO webhook_events (event, item_id, account_id, payload) VALUES ($1, $2, $3, $4)',
        [e.event ?? null, e.itemId ?? null, e.accountId ?? null, JSON.stringify(e.payload ?? {})]);
      await pool.query(`DELETE FROM webhook_events WHERE received_at < now() - interval '90 days'`);
    },
    // ---- perguntas do bot (Telegram)
    // Cria a pergunta se ainda não houver uma aberta para a mesma descrição; devolve o id ou null.
    async createPrompt({ match, txId, description, category, body }) {
      const { rows } = await pool.query(
        `INSERT INTO telegram_prompts (match, tx_id, description, category, body) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (match) WHERE answered_at IS NULL DO NOTHING RETURNING id`, [match, txId, description, category, body]);
      return rows[0] ? Number(rows[0].id) : null;
    },
    async setPromptMessages(id, messages) {
      await pool.query('UPDATE telegram_prompts SET messages = $2 WHERE id = $1', [id, JSON.stringify(messages)]);
    },
    async getPrompt(id) {
      const { rows } = await pool.query('SELECT * FROM telegram_prompts WHERE id = $1', [id]);
      return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
    },
    // Fecha a pergunta (uma vez só): devolve false se já tinha sido respondida.
    async answerPrompt(id, chosen) {
      return (await pool.query('UPDATE telegram_prompts SET chosen = $2, answered_at = now() WHERE id = $1 AND answered_at IS NULL', [id, chosen])).rowCount > 0;
    },
    async lastWebhooks(limit = 10) {
      return (await pool.query('SELECT received_at, event, item_id FROM webhook_events ORDER BY received_at DESC LIMIT $1', [limit])).rows;
    },

    async logSync(run) {
      await pool.query(
        `INSERT INTO sync_runs (started_at, trigger, accounts, fetched, inserted, updated, removed, error) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [run.startedAt, run.trigger, run.accounts, run.fetched, run.inserted, run.updated, run.removed, run.error ?? null]);
    },
    async historyStatus() {
      const [acc, last] = await Promise.all([
        pool.query(`SELECT a.id, a.data->>'name' AS name, a.data->>'institution' AS institution, a.kind,
                           count(t.id) FILTER (WHERE t.removed_at IS NULL) AS transactions,
                           min(t.date_local) FILTER (WHERE t.removed_at IS NULL) AS oldest,
                           max(t.date_local) FILTER (WHERE t.removed_at IS NULL) AS newest,
                           count(t.id) FILTER (WHERE t.removed_at IS NOT NULL) AS removed,
                           (SELECT count(*) FROM bills b WHERE b.account_id = a.id) AS bills
                    FROM accounts a LEFT JOIN transactions t ON t.account_id = a.id
                    GROUP BY a.id ORDER BY a.kind, name`),
        pool.query('SELECT * FROM sync_runs ORDER BY finished_at DESC LIMIT 1'),
      ]);
      const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
      return {
        accounts: acc.rows.map((r) => ({ ...r, transactions: Number(r.transactions), removed: Number(r.removed), bills: Number(r.bills), oldest: iso(r.oldest), newest: iso(r.newest) })),
        lastSync: last.rows[0] || null,
      };
    },

    async listItems() {
      return (await pool.query('SELECT id FROM items ORDER BY created_at')).rows.map((r) => r.id);
    },
    async addItem(id) {
      await pool.query('INSERT INTO items (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
    },
    async removeItem(id) {
      await pool.query('DELETE FROM items WHERE id = $1', [id]);
    },
    async getGoals() {
      const { rows } = await pool.query('SELECT account_id, weekly, monthly FROM goals');
      return Object.fromEntries(rows.map((r) => [r.account_id, clean({ weekly: r.weekly, monthly: r.monthly })]));
    },
    // patch: { weekly?: number|null, monthly?: number|null } — só altera os campos presentes
    async setGoal(accountId, patch) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const cur = (await client.query('SELECT weekly, monthly FROM goals WHERE account_id = $1 FOR UPDATE', [accountId])).rows[0] || {};
        const next = { weekly: cur.weekly ?? null, monthly: cur.monthly ?? null };
        for (const k of ['weekly', 'monthly']) if (k in patch) next[k] = patch[k];
        if (next.weekly == null && next.monthly == null) await client.query('DELETE FROM goals WHERE account_id = $1', [accountId]);
        else await client.query(
          `INSERT INTO goals (account_id, weekly, monthly, updated_at) VALUES ($1, $2, $3, now())
           ON CONFLICT (account_id) DO UPDATE SET weekly = EXCLUDED.weekly, monthly = EXCLUDED.monthly, updated_at = now()`,
          [accountId, next.weekly, next.monthly]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

function clean(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));
}
