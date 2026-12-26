// ═══════════════════════════════════════════════════════════
// CLOUDFLARE WORKER — ServerInvest API
// v3.34: D1 как хранилище (d1KV), миграция KV → D1,
//        удаление агентов, ботов и конкурса.
// ═══════════════════════════════════════════════════════════

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, DELETE',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

const SERVER_CATALOG = {
  standart: { id: 'standart', name: 'Standart', specs: '4 vCore / 8 GB / 100 GB', price: 3500, dailyIncome: 93, monthlyIncome: 2790, paybackDays: 38 },
  business: { id: 'business', name: 'Business', specs: '8 vCore / 16 GB / 200 GB', price: 7500, dailyIncome: 193, monthlyIncome: 5790, paybackDays: 39 },
  ultra: { id: 'ultra', name: 'Ultra', specs: '24 vCore / 64 GB / 1 TB', price: 28000, dailyIncome: 620, monthlyIncome: 18600, paybackDays: 45 },
  titan: { id: 'titan', name: 'Titan', specs: '48 vCore / 128 GB / 2 TB', price: 56000, dailyIncome: 1180, monthlyIncome: 35400, paybackDays: 47 },
  colossus: { id: 'colossus', name: 'Colossus', specs: '96 vCore / 256 GB / 4 TB', price: 112000, dailyIncome: 2300, monthlyIncome: 69000, paybackDays: 49 },
  leviathan: { id: 'leviathan', name: 'Leviathan', specs: '192 vCore / 512 GB / 8 TB', price: 224000, dailyIncome: 4480, monthlyIncome: 134400, paybackDays: 50 },
};

const REFERRAL_BONUS = 50;
const STARS_RATE = 1.5;
const STARS_MIN_RUB = 30;
const USDT_RATE = 83;
const MIN_WITHDRAW_RUB = 5 * USDT_RATE;

const WALLET_PREFIX = 'SQR';
const WALLET_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const WALLET_LEN = 8;
const WALLET_RE = /^SQR[A-HJ-NP-Z2-9]{8}$/;
const TRANSFER_MIN = 10;
const TRANSFER_MAX = 100000;
const TRANSFER_LOCK_TTL_MS = 15000;
const TRANSFER_IDEM_TTL_S = 60 * 60 * 24 * 7;
const TRANSFER_AUDIT_TTL_S = 60 * 60 * 24 * 90;

const CACHE_USERS_KEY = 'cache:users';
const CACHE_USERS_TTL = 15 * 60 * 1000;

const MARKET_PAY_MS = 10 * 60 * 1000;
const MARKET_PAY_OPTIONS_MS = [10 * 60 * 1000, 30 * 60 * 1000];
const MARKET_FEE = 0.018;
const MARKET_MIN_PRICE = 100;
const MARKET_MAX_PRICE = 5000000;
const MARKET_MAX_ACTIVE = 10;

const AGENT_BUY_MIN_MARKUP = 0.01;
const AGENT_BUY_MAX_MARKUP = 0.60;
const AGENT_SELL_MIN_MARKUP = -0.30;
const AGENT_SELL_MAX_MARKUP = 0.60;
const AGENT_LOTS_TARGET = 6;
const AGENT_MAX_TRADES_PER_RUN = 12;
const AGENT_FORCE_WINDOW_MS = 5 * 60 * 1000;
const LOT_STALE_MS = 24 * 60 * 60 * 1000;
const AGENT_MODELS_FOR_BUY = ['standart', 'business', 'ultra', 'titan'];

const LOT_CLOSED_TTL_S = 60 * 60 * 24 * 30;
const STATS_DAY_TTL_S = 60 * 60 * 24 * 120;
const MARKET_STATS_KEY = 'market_stats';
const MARKET_STATS_DAILY_PREFIX = 'market_stats:day:';

const r2 = n => Math.round(Number(n) * 100) / 100;

/* ═══ Анонимные английские имена для биржи ═══ */
const ALIAS_ADJ = [
  'Kiddy','Lunar','Nova','Misty','Orbit','Pixel','Runic','Kite','Vortex','Echo','Frost','Aster',
  'Lynx','Dune','Iris','Nimbus','Sable','Terra','Vega','Wisp','Zephyr','Kairo','Maze','Onyx',
  'Pulse','Quartz','Silent','Swift','Brave','Clever','Cosmic','Golden','Silver','Crimson','Shadow',
];
const ALIAS_NOUN = [
  'When','Mist','Sova','Juno','Vale','Dax','Lumi','Neko','Taro','Vex','Rift','Sora','Lisohd',
  'Korvi','Tarn','Yuno','Bexa','Miro','Quill','Fenn','Rook','Kite','Star','Wolf','Fox','Bear',
  'Hawk','Raven','Falcon','Otter','Tiger','Panda','Koala','Lynx','Puma','Cobra','Orca',
];
function randomAlias(seed = '') {
  let h = 2166136261 >>> 0;
  const s = String(seed || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const adj = ALIAS_ADJ[h % ALIAS_ADJ.length];
  const noun = ALIAS_NOUN[(h >>> 8) % ALIAS_NOUN.length];
  return `${adj} ${noun}`;
}

/* ═══════════════════════════════════════════════════════════
   D1-KV ADAPTER — эмуляция KV API поверх D1 (таблица kv)
   ═══════════════════════════════════════════════════════════ */
function d1KV(env) {
  const DB = env.DB;
  if (!DB) throw new Error('D1 binding DB не настроен');

  return {
    async get(key, opts) {
      const row = await DB.prepare('SELECT v FROM kv WHERE k = ?').bind(key).first();
      if (!row) return null;
      if (opts && opts.type === 'json') {
        try { return JSON.parse(row.v); } catch (e) { return null; }
      }
      return row.v;
    },
    async put(key, value, opts = {}) {
      await DB.prepare(
        'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
      ).bind(key, String(value)).run();
    },
    async delete(key) {
      await DB.prepare('DELETE FROM kv WHERE k = ?').bind(key).run();
    },
    async list({ prefix = '', cursor, limit = 1000 } = {}) {
      const offset = Number(cursor) || 0;
      const rows = await DB.prepare(
        'SELECT k, v FROM kv WHERE k LIKE ? ORDER BY k LIMIT ? OFFSET ?'
      ).bind(prefix + '%', limit, offset).all();
      const results = rows.results || [];
      const keys = results.map(r => ({ name: r.k }));
      const complete = results.length < limit;
      return {
        keys,
        list_complete: complete,
        cursor: complete ? undefined : String(offset + limit),
      };
    },
  };
}

export default {
  async fetch(request, env, ctx) {
    if (env.DB) env.WITHDRAWALS = d1KV(env);

    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      if (!env.WITHDRAWALS) {
        return json({ error: 'Не подключено хранилище: добавьте D1 binding с именем DB' }, 500);
      }

      if (path === '/' && request.method === 'GET') {
        return json({ ok: true, service: 'ServerInvest API', version: '3.34', storage: env.DB ? 'D1' : 'KV', ts: Date.now() });
      }

      if (path === '/webhook' && request.method === 'POST') {
        if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== await webhookSecret(env)) {
          return new Response('Forbidden', { status: 403 });
        }
        const update = await request.json();
        if (update.pre_checkout_query) {
          const q = update.pre_checkout_query;
          let okPay = q.currency === 'XTR';
          try { okPay = okPay && !!JSON.parse(q.invoice_payload || '{}').u; } catch (e) { okPay = false; }
          await tg(env, 'answerPreCheckoutQuery', okPay ? { pre_checkout_query_id: q.id, ok: true } : { pre_checkout_query_id: q.id, ok: false, error_message: 'Не удалось подтвердить платёж' });
          return new Response('ok');
        }
        if (update.update_id !== undefined) {
          const dk = `upd:${update.update_id}`;
          if (await env.WITHDRAWALS.get(dk)) return new Response('ok');
          await env.WITHDRAWALS.put(dk, '1', { expirationTtl: 3600 });
        }
        try {
          if (update.message?.successful_payment) { await handleStarsPayment(env, update.message.successful_payment); return new Response('ok'); }
          await handleUpdate(env, update);
        } catch (e) { console.error('Bot error:', e.stack || e.message); }
        return new Response('ok');
      }

      if (path === '/setup') {
        if (!env.ADMIN_PASSWORD || url.searchParams.get('key') !== env.ADMIN_PASSWORD) return json({ error: 'Forbidden' }, 403);
        const config = {
          BOT_TOKEN: !!env.BOT_TOKEN,
          ADMIN_ID: !!env.ADMIN_ID,
          ADMIN_LOGIN: !!env.ADMIN_LOGIN,
          ADMIN_PASSWORD: !!env.ADMIN_PASSWORD,
          KV_WITHDRAWALS: !!env.WITHDRAWALS,
          D1_DB: !!env.DB,
          KV_OLD: !!env.KV_OLD,
          CISPAY: !!(env.CISPAY_SHOP_ID && env.CISPAY_API_KEY),
          CRYPTO_PAY: !!env.CRYPTO_PAY_TOKEN,
          MM_USERNAME: env.MM_USERNAME || null,
          FEE_USERNAME: env.FEE_USERNAME || null,
          AGENT_USERNAMES: env.AGENT_USERNAMES || null,
        };
        if (!env.BOT_TOKEN) return json({ ok: false, config });
        const set = await tg(env, 'setWebhook', { url: `${url.origin}/webhook`, secret_token: await webhookSecret(env), allowed_updates: ['message', 'callback_query', 'pre_checkout_query'] });
        const info = await tg(env, 'getWebhookInfo', {});
        const test = env.ADMIN_ID ? await tg(env, 'sendMessage', { chat_id: env.ADMIN_ID, parse_mode: 'HTML', text: `${pe('ok')} Бот подключён` }) : null;
        return json({ ok: set.ok, config, webhook: info.result, adminMessage: test && (test.ok || test.description) });
      }

      if (path.startsWith('/api/admin/') && path !== '/api/admin/login') {
        const token = getToken(request);
        if (!token || !await env.WITHDRAWALS.get(`admin_session:${token}`)) return json({ error: 'Unauthorized' }, 401);
      }

      // ── МИГРАЦИЯ KV → D1 + чистка агентов/ботов/конкурса ──
      if (path === '/api/admin/migrate-kv-to-d1' && request.method === 'POST') {
        const DB = env.DB;
        if (!DB) return json({ error: 'D1 binding DB не настроен' }, 500);
        const kvOld = env.KV_OLD;
        if (!kvOld) return json({ error: 'KV_OLD binding не настроен' }, 500);

        const prefixes = [
          'user:', 'session:', 'refcode:', 'wallet:', 'tg_user:', 'tg_username:',
          'transfer:', 'transfer_idem:', 'transfer_lock:', 'withdraw:', 'withdraw_lock:',
          'verify_request:', 'verify_request_id:', 'promo:', 'promo_by_code:',
          'crypto_invoice:', 'cispay_invoice:', 'stars_paid:',
          'market:lot:', 'market_stats', 'market_stats:day:',
          'daily_income_done:', 'daily_income_user:', 'daily_income_lock:',
          'upd:', 'bc_queue', 'bc_state', 'wh_stars_v1', 'admin_session:',
          'market:trading', 'market_bots_last', 'market_bot_trade_last',
          'lock:', 'migration:', 'contest_result:', 'contest_fake', 'site_top_list', 'cache:leaderboard',
        ];

        const agentNames = new Set([
          ...agentUsernames(env),
          'imgoin', 'tg_576016_pal', 'user_84305140619586',
        ]);
        const agentPrefixes = new Set([...agentNames].map(n => `user:${n.toLowerCase()}`));

        let migrated = 0, errors = 0, scanned = 0, skipped = 0;
        const seen = new Set();

        const isAgentLot = (lot) => {
          if (!lot) return false;
          const owner = String(lot.owner || '').toLowerCase();
          if (lot.agent || lot.bot) return true;
          if (agentNames.has(owner)) return true;
          if (String(lot.id || '').startsWith('mm_') || String(lot.id || '').startsWith('bot_')) return true;
          return false;
        };

        const sanitizeUser = (u) => {
          if (!u || typeof u !== 'object') return null;
          const uname = String(u.username || '').toLowerCase();
          if (agentNames.has(uname) || uname.startsWith('bot_')) return null;
          // конкурс — удалить
          delete u.contestPoints;
          delete u.topPlace;
          delete u.contest_pts;
          // если user — агент по полям
          if (u.agent === true || u.isAgent === true || u.isBot === true || u.bot === true) return null;
          return u;
        };

        for (const prefix of prefixes) {
          let cursor;
          do {
            let list;
            try { list = await kvOld.list({ prefix, cursor }); }
            catch (e) { errors++; break; }

            for (const k of list.keys) {
              const name = k.name;
              if (seen.has(name)) continue;
              seen.add(name);
              scanned++;

              // агентские user-ключи и бот-ключи — пропустить
              if (agentPrefixes.has(name)) { skipped++; continue; }
              if (name.startsWith('user:bot_')) { skipped++; continue; }
              if (name.startsWith('market:lot:bot_')) { skipped++; continue; }
              if (name.startsWith('market:lot:mm_')) { skipped++; continue; }

              try {
                const val = await kvOld.get(name);
                if (val === null || val === undefined) continue;

                // пользователи — чистим от конкурса/агентов
                if (name.startsWith('user:')) {
                  let u; try { u = JSON.parse(val); } catch (e) { u = null; }
                  if (u) {
                    const clean = sanitizeUser(u);
                    if (!clean) { skipped++; continue; }
                    await DB.prepare(
                      'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
                    ).bind(name, JSON.stringify(clean)).run();
                    migrated++;
                    continue;
                  }
                }

                // лоты — чистим от агентов/ботов
                if (name.startsWith('market:lot:')) {
                  let lot; try { lot = JSON.parse(val); } catch (e) { lot = null; }
                  if (lot) {
                    if (isAgentLot(lot)) { skipped++; continue; }
                    await DB.prepare(
                      'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
                    ).bind(name, JSON.stringify(lot)).run();
                    migrated++;
                    continue;
                  }
                }

                // конкурсные ключи — не переносим
                if (name.startsWith('contest_') || name === 'site_top_list' || name === 'cache:leaderboard') {
                  skipped++;
                  continue;
                }

                await DB.prepare(
                  'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
                ).bind(name, String(val)).run();
                migrated++;
              } catch (e) { errors++; }
            }
            cursor = list.list_complete ? undefined : list.cursor;
          } while (cursor);
        }

        // Дополнительная чистка уже в D1: удалить agent/bot лоты и конкурсные поля
        await DB.prepare("DELETE FROM kv WHERE k LIKE 'market:lot:bot_%' OR k LIKE 'market:lot:mm_%'").run();
        await DB.prepare("DELETE FROM kv WHERE k LIKE 'user:bot_%'").run();
        await DB.prepare("DELETE FROM kv WHERE k LIKE 'contest_%' OR k IN ('site_top_list','cache:leaderboard')").run();
        // Удалить агентов в D1
        for (const n of agentNames) {
          await DB.prepare('DELETE FROM kv WHERE k = ?').bind(`user:${n}`).run();
        }

        return json({ ok: true, scanned, migrated, skipped, errors });
      }

      // ── АВТОРИЗАЦИЯ ──
      if (path === '/api/auth/login' && request.method === 'POST') {
        try {
          const body = await request.json().catch(() => ({}));
          const username = String(body.username || '').trim();
          const password = String(body.password || '');
          if (!username || !password) return json({ error: 'Missing fields' }, 400);
          const userKey = `user:${username.toLowerCase()}`;
          const raw = await env.WITHDRAWALS.get(userKey);
          if (!raw) return json({ error: 'Неверный логин или пароль' }, 401);
          let user; try { user = JSON.parse(raw); } catch (e) { return json({ error: 'Повреждённая запись пользователя' }, 500); }
          if (!user || String(user.password) !== password) return json({ error: 'Неверный логин или пароль' }, 401);
          await ensureWalletAddress(env, user, userKey);
          const token = generateToken();
          const session = { token, userId: user.id, username: user.username, createdAt: Date.now(), expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000 };
          await env.WITHDRAWALS.put(`session:${token}`, JSON.stringify(session), { expirationTtl: 60 * 60 * 24 * 7 });
          return json({ ok: true, token, user: sanitizeUser(user) });
        } catch (e) {
          console.error('login error:', e.message);
          return json({ error: 'Ошибка входа: ' + e.message }, 500);
        }
      }

      if (path === '/api/auth/me' && request.method === 'GET') {
        try {
          const token = getToken(request);
          if (!token) return json({ error: 'No token' }, 401);
          const sessionRaw = await env.WITHDRAWALS.get(`session:${token}`);
          if (!sessionRaw) return json({ error: 'Invalid session' }, 401);
          let session; try { session = JSON.parse(sessionRaw); } catch (e) { await env.WITHDRAWALS.delete(`session:${token}`); return json({ error: 'Invalid session' }, 401); }
          if (Number(session.expiresAt) < Date.now()) { await env.WITHDRAWALS.delete(`session:${token}`); return json({ error: 'Session expired' }, 401); }
          const userKey = `user:${String(session.username || '').toLowerCase()}`;
          const userRaw = await env.WITHDRAWALS.get(userKey);
          if (!userRaw) return json({ error: 'User not found' }, 404);
          let user; try { user = JSON.parse(userRaw); } catch (e) { return json({ error: 'Повреждённая запись пользователя' }, 500); }
          await ensureWalletAddress(env, user, userKey);
          return json({ ok: true, user: sanitizeUser(user) });
        } catch (e) {
          console.error('me error:', e.message);
          return json({ error: 'Ошибка: ' + e.message }, 500);
        }
      }

      if (path === '/api/telegram/webapp-auth' && request.method === 'POST') {
        try {
          const body = await request.json().catch(() => ({}));
          const initData = body.initData || '';
          if (!initData) return json({ ok: false, error: 'no_initdata', message: 'Откройте приложение через кнопку в боте' }, 400);

          const verified = await verifyInitData(env, initData);
          if (!verified.ok) return json({ ok: false, error: verified.error || 'bad_signature', message: verified.message || 'Не удалось проверить Telegram' }, 401);

          const params = new URLSearchParams(initData);
          const userStr = params.get('user');
          if (!userStr) return json({ ok: false, error: 'no_user' }, 401);
          let tgUser; try { tgUser = JSON.parse(userStr); } catch (e) { return json({ ok: false, error: 'invalid_user_json' }, 401); }
          if (!tgUser || !tgUser.id) return json({ ok: false, error: 'no_chat_id' }, 401);

          const chatId = String(tgUser.id);
          const acc = await ensureAccount(env, tgUser, chatId);
          const user = acc.user;
          const userKey = `user:${user.username.toLowerCase()}`;

          let changed = false;
          if (tgUser.username && user.telegramUsername !== tgUser.username) { user.telegramUsername = tgUser.username; changed = true; }
          if (tgUser.first_name && user.telegramFirstName !== tgUser.first_name) { user.telegramFirstName = tgUser.first_name; changed = true; }
          if (user.telegramChatId !== chatId) { user.telegramChatId = chatId; changed = true; }
          if (changed) await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
          await ensureWalletAddress(env, user, userKey);

          const token = generateToken();
          const session = { token, userId: user.id, username: user.username, createdAt: Date.now(), expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000 };
          await env.WITHDRAWALS.put(`session:${token}`, JSON.stringify(session), { expirationTtl: 60 * 60 * 24 * 7 });
          return json({ ok: true, token, user: sanitizeUser(user) });
        } catch (e) {
          console.error('webapp-auth error:', e.stack || e.message);
          return json({ ok: false, error: 'server_error', message: 'Ошибка сервера: ' + e.message }, 500);
        }
      }

      if (path === '/api/user/change-password' && request.method === 'POST') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        const body = await request.json().catch(() => ({}));
        const { oldPassword, newPassword } = body;
        if (String(newPassword || '').length < 6) return json({ error: 'Пароль минимум 6 символов' }, 400);
        const userKey = `user:${user.username.toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(userKey);
        if (!raw) return json({ error: 'User not found' }, 404);
        const fresh = JSON.parse(raw);
        if (fresh.password !== oldPassword) return json({ error: 'Неверный текущий пароль' }, 401);
        fresh.password = newPassword;
        await env.WITHDRAWALS.put(userKey, JSON.stringify(fresh));
        return json({ ok: true });
      }

      if (path === '/api/user/change-name' && request.method === 'POST') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        if (!user.verified) return json({ error: 'Изменять имя можно только после верификации' }, 403);
        const body = await request.json().catch(() => ({}));
        const newName = String(body.displayName || '').trim().slice(0, 30);
        if (newName.length < 2) return json({ error: 'Имя должно быть не короче 2 символов' }, 400);
        const userKey = `user:${user.username.toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(userKey);
        if (!raw) return json({ error: 'User not found' }, 404);
        const fresh = JSON.parse(raw);
        fresh.displayName = newName;
        await env.WITHDRAWALS.put(userKey, JSON.stringify(fresh));
        await invalidateUsersCache(env);
        return json({ ok: true, displayName: newName });
      }

      // ── ВЕРИФИКАЦИЯ ──
      if (path === '/api/user/verification/request' && request.method === 'POST') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        if (user.verified) return json({ error: 'Вы уже верифицированы' }, 400);

        const body = await request.json().catch(() => ({}));
        const phone = String(body.phone || '').trim().replace(/[^\d+]/g, '').slice(0, 20);
        const extra = String(body.extra || '').trim().slice(0, 500);

        if (!phone) return json({ error: 'Укажите номер телефона' }, 400);
        if (phone.replace(/\D/g, '').length < 10) return json({ error: 'Некорректный номер телефона' }, 400);

        const existingRaw = await env.WITHDRAWALS.get(`verify_request:${user.username.toLowerCase()}`);
        if (existingRaw) {
          const existing = JSON.parse(existingRaw);
          if (existing.status === 'pending') return json({ error: 'Заявка уже отправлена и ожидает рассмотрения' }, 400);
          if (existing.status === 'approved') return json({ error: 'Ваша заявка уже одобрена' }, 400);
        }

        const requestId = `vr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const payload = {
          id: requestId,
          username: user.username,
          userId: user.id,
          phone,
          extra,
          telegramUsername: user.telegramUsername || '',
          telegramChatId: user.telegramChatId || '',
          walletAddress: user.walletAddress || '',
          status: 'pending',
          createdAt: Date.now(),
        };
        await env.WITHDRAWALS.put(`verify_request:${user.username.toLowerCase()}`, JSON.stringify(payload), { expirationTtl: 60 * 60 * 24 * 30 });
        await env.WITHDRAWALS.put(`verify_request_id:${requestId}`, user.username.toLowerCase(), { expirationTtl: 60 * 60 * 24 * 30 });

        await notifyAdmin(
          env,
          `${pe('user')} <b>Новая заявка на верификацию</b>\n\n` +
          `${pe('key')} Логин: <code>${esc(user.username)}</code>\n` +
          `${pe('sum')} ID: <code>${user.id}</code>\n` +
          `📱 Телефон: <code>${esc(phone)}</code>\n` +
          `${pe('globe')} TG: ${tgName(user.telegramUsername)}\n` +
          `💳 Кошелёк: <code>${esc(user.walletAddress || '—')}</code>` +
          (extra ? `\n📝 Доп. инфо: ${esc(extra)}` : ''),
          [[{ text: '✅ Одобрить', callback_data: `vr_ok:${requestId}` }, { text: '❌ Отклонить', callback_data: `vr_no:${requestId}` }]]
        );
        return json({ ok: true, requestId });
      }

      if (path === '/api/user/verification/status' && request.method === 'GET') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        const raw = await env.WITHDRAWALS.get(`verify_request:${user.username.toLowerCase()}`);
        const request = raw ? JSON.parse(raw) : null;
        return json({ ok: true, verified: !!user.verified, request });
      }

      // ── РЕФЕРАЛЫ ──
      if (path === '/api/user/referrals' && request.method === 'GET') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        const userKey = `user:${user.username.toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(userKey);
        if (!raw) return json({ error: 'User not found' }, 404);
        const fresh = JSON.parse(raw);
        let refCode = fresh.refCode;
        if (!refCode) {
          refCode = generateRefCode(fresh.username);
          fresh.refCode = refCode;
          await env.WITHDRAWALS.put(userKey, JSON.stringify(fresh));
          await env.WITHDRAWALS.put(`refcode:${refCode}`, fresh.username);
        } else {
          const existingRef = await env.WITHDRAWALS.get(`refcode:${refCode}`);
          if (!existingRef) await env.WITHDRAWALS.put(`refcode:${refCode}`, fresh.username);
        }
        const users = await getCachedUsers(env);
        const referrals = users.filter(u => u.referredBy === refCode).map(u => ({ username: u.username, joinedAt: u.createdAt }));
        const totalEarned = referrals.length * REFERRAL_BONUS;
        return json({ ok: true, refCode, link: `https://t.me/serverinvestapp?start=ref_${refCode}`, referrals, totalReferrals: referrals.length, totalEarned });
      }

      // ── СЕРВЕРЫ ──
      if (path === '/api/servers/catalog' && request.method === 'GET') {
        return json({ ok: true, catalog: Object.values(SERVER_CATALOG) });
      }

      if (path === '/api/servers/my' && request.method === 'GET') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        return json({ ok: true, servers: user.servers || [] });
      }

      if (path === '/api/servers/request' && request.method === 'POST') {
        return json({ error: 'Серверы теперь покупаются только на бирже' }, 410);
      }

      // ── P2P ПЕРЕВОДЫ ──
      if (path === '/api/transfer' && request.method === 'POST') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        if (!user.verified) return json({ error: 'Для переводов нужна верификация. Напишите в поддержку.' }, 403);

        const body = await request.json().catch(() => ({}));
        const toRaw = String(body.address || body.to || '').trim().toUpperCase().replace(/\s+/g, '');
        const amount = Number(body.amount);
        const idempotencyKey = String(body.idempotencyKey || '').slice(0, 80);

        if (!toRaw) return json({ error: 'Укажите адрес получателя' }, 400);
        if (!WALLET_RE.test(toRaw)) return json({ error: 'Неверный формат адреса (SQR + 8 символов)' }, 400);
        if (!Number.isFinite(amount) || amount <= 0) return json({ error: 'Неверная сумма' }, 400);
        if (amount < TRANSFER_MIN) return json({ error: `Минимум ${TRANSFER_MIN} ₽` }, 400);
        if (amount > TRANSFER_MAX) return json({ error: `Максимум ${TRANSFER_MAX.toLocaleString('ru-RU')} ₽ за операцию` }, 400);

        const toLogin = await env.WITHDRAWALS.get(`wallet:${toRaw}`);
        if (!toLogin) return json({ error: 'Кошелёк не найден' }, 404);
        if (toLogin.toLowerCase() === user.username.toLowerCase()) {
          return json({ error: 'Нельзя перевести на свой кошелёк' }, 400);
        }
        const toKey = `user:${toLogin.toLowerCase()}`;
        const toRawUser = await env.WITHDRAWALS.get(toKey);
        if (!toRawUser) return json({ error: 'Получатель не найден' }, 404);

        const opId = idempotencyKey || `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const idemKey = `transfer_idem:${user.username.toLowerCase()}:${opId}`;
        const prevOp = await env.WITHDRAWALS.get(idemKey);
        if (prevOp) return json({ error: 'Операция уже выполнена', transferId: prevOp }, 409);

        const lockKey = `transfer_lock:${user.username.toLowerCase()}`;
        const lockVal = await env.WITHDRAWALS.get(lockKey);
        if (lockVal && Date.now() - Number(lockVal) < TRANSFER_LOCK_TTL_MS) {
          return json({ error: 'Подождите, предыдущая операция ещё выполняется' }, 429);
        }
        await env.WITHDRAWALS.put(lockKey, String(Date.now()), { expirationTtl: 60 });

        try {
          const fromKey = `user:${user.username.toLowerCase()}`;
          const fromRaw = await env.WITHDRAWALS.get(fromKey);
          if (!fromRaw) { await env.WITHDRAWALS.delete(lockKey); return json({ error: 'Отправитель не найден' }, 404); }
          const fromUser = JSON.parse(fromRaw);
          const toUser = JSON.parse(toRawUser);
          const fromBalance = Number(fromUser.balance) || 0;
          if (amount > fromBalance) { await env.WITHDRAWALS.delete(lockKey); return json({ error: 'Недостаточно средств' }, 400); }

          const dateStr = new Date().toLocaleString('ru-RU');
          const fromNew = Math.round((fromBalance - amount) * 100) / 100;
          const toNew = Math.round(((Number(toUser.balance) || 0) + amount) * 100) / 100;

          await ensureWalletAddress(env, fromUser, fromKey);

          fromUser.balance = fromNew;
          fromUser.transactions = fromUser.transactions || [];
          fromUser.transactions.push({ title: `Перевод на ${toRaw}`, amount, positive: false, ts: Date.now(), date: dateStr });
          if (fromUser.transactions.length > 200) fromUser.transactions = fromUser.transactions.slice(-200);

          toUser.balance = toNew;
          toUser.transactions = toUser.transactions || [];
          toUser.transactions.push({ title: `Перевод от ${fromUser.walletAddress || fromUser.username}`, amount, positive: true, ts: Date.now(), date: dateStr });
          if (toUser.transactions.length > 200) toUser.transactions = toUser.transactions.slice(-200);

          await env.WITHDRAWALS.put(toKey, JSON.stringify(toUser));
          await env.WITHDRAWALS.put(fromKey, JSON.stringify(fromUser));

          const transferId = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          await env.WITHDRAWALS.put(`transfer:${transferId}`, JSON.stringify({
            id: transferId,
            from: fromUser.username, fromAddr: fromUser.walletAddress,
            to: toUser.username, toAddr: toRaw,
            amount, ts: Date.now(), date: dateStr, createdAt: Date.now(),
          }), { expirationTtl: TRANSFER_AUDIT_TTL_S });

          await env.WITHDRAWALS.put(idemKey, transferId, { expirationTtl: TRANSFER_IDEM_TTL_S });
          await env.WITHDRAWALS.delete(lockKey);
          await invalidateUsersCache(env);

          await notifyBalance(env, fromUser, -amount, 'Перевод средств', `Перевод → ${toRaw}`);
          await notifyBalance(env, toUser, amount, 'Перевод средств', `Перевод ← ${fromUser.walletAddress || fromUser.username}`);

          return json({ ok: true, transferId, balance: fromNew });
        } catch (e) {
          await env.WITHDRAWALS.delete(lockKey);
          console.error('transfer error:', e.stack || e.message);
          return json({ error: 'Ошибка перевода: ' + e.message }, 500);
        }
      }

      if (path === '/api/transfer/history' && request.method === 'GET') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        const items = []; let cursor;
        do {
          const list = await env.WITHDRAWALS.list({ prefix: 'transfer:', cursor });
          for (const k of list.keys) {
            const raw = await env.WITHDRAWALS.get(k.name);
            if (!raw) continue;
            try { const t = JSON.parse(raw); if (t.from === user.username || t.to === user.username) items.push(t); } catch (e) {}
          }
          cursor = list.list_complete ? undefined : list.cursor;
        } while (cursor);
        items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        return json({ ok: true, items: items.slice(0, 100) });
      }

      // ── ВЫВОД ──
      if (path === '/api/withdraw' && request.method === 'POST') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        if (!user.verified) return json({ error: 'Для вывода нужна верификация. Напишите в поддержку.' }, 403);

        const body = await request.json().catch(() => ({}));
        const amount = Number(body.amount);
        const network = String(body.network || 'USDT').slice(0, 10);
        const wallet = String(body.wallet || '').trim().slice(0, 120);
        const date = body.date || new Date().toLocaleString('ru-RU');
        const tgUsername = user.telegramUsername || String(body.username || '').slice(0, 40);

        if (!(amount > 0)) return json({ error: 'Неверная сумма' }, 400);
        if (amount < MIN_WITHDRAW_RUB) return json({ error: `Минимальная сумма вывода — ${MIN_WITHDRAW_RUB} ₽` }, 400);
        if (!wallet) return json({ error: 'Укажите кошелёк' }, 400);
        if (network === 'USDT' && !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(wallet))
          return json({ error: 'Некорректный USDT TRC-20 кошелёк' }, 400);
        if (network === 'GRAM' && !/^(UQ|EQ)[A-Za-z0-9_-]{46}$/.test(wallet))
          return json({ error: 'Некорректный GRAM (TON) кошелёк' }, 400);

        const userKey = `user:${user.username.toLowerCase()}`;
        const lockKey = `withdraw_lock:${user.username.toLowerCase()}`;
        const lockVal = await env.WITHDRAWALS.get(lockKey);
        if (lockVal && Date.now() - Number(lockVal) < 10000) {
          return json({ error: 'Подождите, предыдущая заявка ещё обрабатывается' }, 429);
        }
        await env.WITHDRAWALS.put(lockKey, String(Date.now()), { expirationTtl: 30 });

        try {
          const freshRaw = await env.WITHDRAWALS.get(userKey);
          if (!freshRaw) { await env.WITHDRAWALS.delete(lockKey); return json({ error: 'Пользователь не найден' }, 404); }
          const fresh = JSON.parse(freshRaw);
          const balance = Number(fresh.balance) || 0;
          if (amount > balance) { await env.WITHDRAWALS.delete(lockKey); return json({ error: 'Недостаточно средств' }, 400); }

          const withdrawalId = `w_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const newBalance = Math.round((balance - amount) * 100) / 100;

          fresh.balance = newBalance;
          fresh.transactions = fresh.transactions || [];
          fresh.transactions.push({
            title: `Заявка на вывод (${network}) — заморожено`,
            amount,
            positive: false,
            ts: Date.now(),
            date,
          });
          if (fresh.transactions.length > 200) fresh.transactions = fresh.transactions.slice(-200);

          await env.WITHDRAWALS.put(userKey, JSON.stringify(fresh));
          await env.WITHDRAWALS.put(`withdraw:${withdrawalId}`, JSON.stringify({
            id: withdrawalId,
            username: fresh.username,
            userId: fresh.id,
            amount: Number(amount),
            wallet, network, tgUsername, date,
            status: 'pending',
            frozen: true,
            createdAt: Date.now(),
          }), { expirationTtl: 60 * 60 * 24 * 30 });

          await env.WITHDRAWALS.delete(lockKey);
          await invalidateUsersCache(env);

          await notifyAdmin(env,
            `${pe('money')} <b>Заявка на вывод</b>\n\n` +
            `${pe('user')} ${tgName(tgUsername)} (<code>${esc(fresh.username)}</code>)\n` +
            `${pe('sum')} Сумма: <b>${amount} ₽</b>\n` +
            `${pe('globe')} Сеть: ${esc(network)}\n` +
            `${pe('key')} Кошелёк: <code>${esc(wallet)}</code>`,
            [[{ text: '✅ Одобрить', callback_data: `wd_ok:${withdrawalId}` }, { text: '❌ Отклонить', callback_data: `wd_no:${withdrawalId}` }]]
          );

          return json({ ok: true, withdrawalId, balance: newBalance });
        } catch (e) {
          await env.WITHDRAWALS.delete(lockKey);
          console.error('withdraw error:', e.stack || e.message);
          return json({ error: 'Ошибка вывода: ' + e.message }, 500);
        }
      }

      if (path === '/api/withdraw/list' && request.method === 'GET') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        const userId = user.id;
        const result = []; let cursor;
        do {
          const list = await env.WITHDRAWALS.list({ prefix: 'withdraw:', cursor });
          for (const key of list.keys) {
            const raw = await env.WITHDRAWALS.get(key.name);
            if (raw) { try { const item = JSON.parse(raw); if (String(item.userId) === String(userId)) result.push(item); } catch (e) {} }
          }
          cursor = list.list_complete ? undefined : list.cursor;
        } while (cursor);
        result.sort((a, b) => b.createdAt - a.createdAt);
        return json({ ok: true, items: result });
      }

      // ── ПЛАТЕЖИ ──
      if (path === '/api/payments/cispay/create' && request.method === 'POST') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        const body = await request.json().catch(() => ({}));
        const amountRub = Number(body.amount);
        const method = String(body.method || 'SBP').toUpperCase();
        if (!amountRub || amountRub < 100) return json({ error: 'Минимум 100 ₽' }, 400);
        const cisBody = {
          amount: amountRub * 100, currency: 'RUB', order_id: 'si_' + user.id + '_' + Date.now(),
          payment_method: method, customer_id: String(user.id),
          description: `Пополнение ServerInvest · ${user.username}`,
          redirect_success_url: 'https://t.me/ServerInvestapp', redirect_fail_url: 'https://t.me/ServerInvestapp',
        };
        const cisRes = await fetch('https://api.cispay.app/payments', {
          method: 'POST',
          headers: { 'X-Shop-ID': env.CISPAY_SHOP_ID, 'X-Api-Key': env.CISPAY_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify(cisBody),
        });
        const cisData = await cisRes.json().catch(() => ({}));
        if (!cisRes.ok || !cisData.payment_url) return json({ error: 'Ошибка CisPay' }, 500);
        await env.WITHDRAWALS.put(`cispay_invoice:${cisData.id}`, JSON.stringify({ id: cisData.id, username: user.username, amountRub, status: 'PENDING' }), { expirationTtl: 60 * 60 * 24 * 3 });
        return json({ ok: true, payment_url: cisData.payment_url });
      }

      if (path === '/api/payments/cispay/webhook' && request.method === 'POST') {
        const rawBody = await request.text();
        const signature = request.headers.get('X-Signature') || '';
        const expectedSig = await hmacHex(env.CISPAY_API_KEY, rawBody);
        if (signature !== expectedSig) return json({ ok: false }, 401);
        let update; try { update = JSON.parse(rawBody); } catch (e) { return json({ ok: false }, 400); }
        if (update.status === 'PAID') {
          const invoiceId = update.id;
          const lockKey = `lock:cispay:${invoiceId}`;
          if (await env.WITHDRAWALS.get(lockKey)) return json({ ok: true });
          await env.WITHDRAWALS.put(lockKey, '1', { expirationTtl: 86400 });
          const invRaw = await env.WITHDRAWALS.get(`cispay_invoice:${invoiceId}`);
          if (invRaw) {
            const inv = JSON.parse(invRaw);
            if (inv.status !== 'PAID') {
              inv.status = 'PAID';
              await env.WITHDRAWALS.put(`cispay_invoice:${invoiceId}`, JSON.stringify(inv));
              await creditUser(env, inv.username, inv.amountRub, 'Пополнение СБП/Карта');
            }
          }
        }
        return json({ ok: true });
      }

      if (path === '/api/payments/stars/create' && request.method === 'POST') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        const body = await request.json().catch(() => ({}));
        const amountRub = Number(body.amount);
        if (!Number.isFinite(amountRub) || amountRub < STARS_MIN_RUB) return json({ error: `Минимум ${STARS_MIN_RUB} ₽` }, 400);
        if (amountRub > 500000) return json({ error: 'Слишком большая сумма' }, 400);
        const stars = Math.ceil(amountRub / STARS_RATE);
        try { await ensureStarsWebhook(env, url.origin); } catch (e) { console.error('ensureStarsWebhook:', e.message); }
        const res = await tg(env, 'createInvoiceLink', {
          title: 'Пополнение баланса',
          description: `Пополнение на ${(stars * STARS_RATE).toLocaleString('ru-RU')} ₽ (1 ⭐ = ${STARS_RATE} ₽)`,
          payload: JSON.stringify({ u: user.username, n: Math.random().toString(36).slice(2, 8) }),
          provider_token: '', currency: 'XTR',
          prices: [{ label: 'Пополнение', amount: stars }],
        });
        if (!res.ok) return json({ error: 'Не удалось создать счёт Stars' }, 500);
        return json({ ok: true, payUrl: res.result, stars });
      }

      if (path === '/api/payments/crypto/create' && request.method === 'POST') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        const body = await request.json().catch(() => ({}));
        const amountRub = Number(body.amount);
        if (!amountRub || amountRub < 300) return json({ error: 'Минимум 300 ₽' }, 400);
        const amountUsdt = (amountRub / USDT_RATE).toFixed(2);
        const cryptoRes = await fetch('https://pay.crypt.bot/api/createInvoice', {
          method: 'POST',
          headers: { 'Crypto-Pay-API-Token': env.CRYPTO_PAY_TOKEN, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            asset: 'USDT', amount: amountUsdt,
            description: `Пополнение ${user.username} на ${amountRub} ₽`,
            payload: JSON.stringify({ username: user.username, amountRub }),
            paid_btn_name: 'openBot', paid_btn_url: 'https://t.me/ServerInvestapp',
          }),
        });
        const cryptoData = await cryptoRes.json();
        if (!cryptoData.ok) return json({ error: 'Ошибка CryptoBot' }, 500);
        await env.WITHDRAWALS.put(`crypto_invoice:${cryptoData.result.invoice_id}`, JSON.stringify({ invoiceId: cryptoData.result.invoice_id, username: user.username, amountRub, status: 'pending' }), { expirationTtl: 60 * 60 * 24 * 3 });
        return json({ ok: true, payUrl: cryptoData.result.pay_url });
      }

      if (path === '/api/payments/crypto/webhook' && request.method === 'POST') {
        const rawBody = await request.text();
        const signature = request.headers.get('crypto-pay-api-signature');
        const secret = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.CRYPTO_PAY_TOKEN));
        const secretKey = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        const expectedSig = await crypto.subtle.sign('HMAC', secretKey, new TextEncoder().encode(rawBody));
        const expectedHex = Array.from(new Uint8Array(expectedSig)).map(b => b.toString(16).padStart(2, '0')).join('');
        if (signature !== expectedHex) return json({ ok: false }, 401);
        let update; try { update = JSON.parse(rawBody); } catch (e) { return json({ ok: false }, 400); }
        if (update.update_type === 'invoice_paid') {
          const invoiceId = update.payload.invoice_id;
          const lockKey = `lock:crypto:${invoiceId}`;
          if (await env.WITHDRAWALS.get(lockKey)) return json({ ok: true });
          await env.WITHDRAWALS.put(lockKey, '1', { expirationTtl: 86400 });
          const invRaw = await env.WITHDRAWALS.get(`crypto_invoice:${invoiceId}`);
          if (invRaw) {
            const inv = JSON.parse(invRaw);
            if (inv.status !== 'paid') {
              inv.status = 'paid';
              await env.WITHDRAWALS.put(`crypto_invoice:${invoiceId}`, JSON.stringify(inv));
              if (inv.kind === 'market') await marketOnCryptoPaid(env, inv);
              else await creditUser(env, inv.username, inv.amountRub, 'Пополнение Crypto USDT');
            }
          }
        }
        return json({ ok: true });
      }

      // ── СТАТУС БИРЖИ (публичный) ──
      if (path === '/api/market/status' && request.method === 'GET') {
        const raw = await env.WITHDRAWALS.get('market:trading');
        return json({ ok: true, tradingEnabled: raw !== '0' });
      }

      // ── БИРЖА ──
      if (path.startsWith('/api/market/')) {
        const auth = await marketAuth(request, env);
        if (!auth) return json({ error: 'Unauthorized' }, 401);
        const { user, key } = auth; const me = user.username;
        const cache = {};

        if (path === '/api/market/lots' && request.method === 'GET') {
          const mode = url.searchParams.get('mode') === 'sell' ? 'sell' : 'buy';
          const model = url.searchParams.get('model');
          const now = Date.now();
          const metas = (await marketListMeta(env)).filter(x => !x.bot && x.m === mode && (x.s === 'active' || (x.s === 'reserved' && (x.ru || 0) < now)) && (!model || model === 'all' || x.mid === model));
          metas.sort((a, b) => mode === 'buy' ? a.p - b.p : b.p - a.p);
          const lots = (await Promise.all(metas.slice(0, 60).map(x => marketGetLot(env, x.id)))).filter(l => l && l.status === 'active' && !l.bot);
          const views = (await Promise.all(lots.map(async l => {
            const v = await marketLotView(env, l, cache);
            if (!v) return null;
            return { ...v, mine: l.owner.toLowerCase() === me.toLowerCase() };
          }))).filter(Boolean);
          return json({ ok: true, lots: views });
        }

        if (path === '/api/market/my' && request.method === 'GET') {
          const lme = me.toLowerCase();
          const metas = (await marketListMeta(env)).filter(x => !x.bot && (String(x.o).toLowerCase() === lme || String(x.cp || '').toLowerCase() === lme));
          metas.sort((a, b) => (b.c || 0) - (a.c || 0));
          const lots = (await Promise.all(metas.slice(0, 100).map(x => marketGetLot(env, x.id)))).filter(Boolean);
          const views = (await Promise.all(lots.map(async l => {
            const v = await marketLotView(env, l, cache);
            if (!v) return null;
            const mineOwner = l.owner.toLowerCase() === lme;
            return { ...v, mode: mineOwner ? l.mode : (l.mode === 'buy' ? 'sell' : 'buy'), mine: mineOwner };
          }))).filter(Boolean);
          return json({ ok: true, lots: views });
        }

        if (request.method !== 'POST') return json({ error: 'Not found' }, 404);

        const tradingRaw = await env.WITHDRAWALS.get('market:trading');
        if (tradingRaw === '0') {
          return json({ error: 'Торги остановлены. Покупка и продажа сейчас недоступны.' }, 423);
        }

        const body = await request.json().catch(() => ({}));

        if (path === '/api/market/create') {
          const mode = body.mode === 'sell' ? 'sell' : 'buy';
          const price = r2(body.price);
          if (!(price >= MARKET_MIN_PRICE) || price > MARKET_MAX_PRICE) return json({ error: `Цена от ${MARKET_MIN_PRICE} до ${MARKET_MAX_PRICE.toLocaleString('ru-RU')} ₽` }, 400);
          const metas = await marketListMeta(env);
          if (metas.filter(x => !x.bot && String(x.o).toLowerCase() === me.toLowerCase() && (x.s === 'active' || x.s === 'reserved')).length >= MARKET_MAX_ACTIVE) return json({ error: `Не более ${MARKET_MAX_ACTIVE} активных объявлений` }, 400);
          const id = `lot_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
          const lot = { id, mode, status: 'active', owner: me, price, createdAt: Date.now() };
          if (mode === 'buy') {
            const srv = (user.servers || []).find(x => String(x.id) === String(body.serverId));
            if (!srv) return json({ error: 'Сервер не найден' }, 400);
            if (srv.locked) return json({ error: 'Сервер уже выставлен на биржу' }, 400);
            Object.assign(lot, { serverId: srv.id, modelId: srv.modelId, modelName: srv.name, specs: srv.specs, dailyIncome: srv.dailyIncome });
            srv.locked = `market:${id}`;
          } else {
            const model = SERVER_CATALOG[body.modelId];
            if (!model) return json({ error: 'Модель не найдена' }, 400);
            if ((Number(user.balance) || 0) < price) return json({ error: 'Недостаточно средств для заморозки' }, 400);
            user.balance = r2(user.balance - price);
            txPush(user, `Биржа: заморозка под заявку ${model.name}`, price, false);
            Object.assign(lot, { modelId: model.id, modelName: model.name, specs: model.specs, dailyIncome: model.dailyIncome, escrow: price });
          }
          await marketSaveLot(env, lot);
          await env.WITHDRAWALS.put(key, JSON.stringify(user));
          await invalidateUsersCache(env);
          return json({ ok: true, id });
        }

        if (path === '/api/market/cancel') {
          const lot = await marketGetLot(env, body.lotId);
          if (!lot || lot.owner.toLowerCase() !== me.toLowerCase()) return json({ error: 'Лот не найден' }, 404);
          if (lot.status !== 'active') return json({ error: lot.status === 'reserved' ? 'Лот зарезервирован покупателем' : 'Лот уже закрыт' }, 400);
          await marketCancelLot(env, lot, 'user_cancel');
          return json({ ok: true });
        }

        if (path === '/api/market/buy') {
          const lot = await marketGetLot(env, body.lotId);
          if (!lot || lot.bot || lot.mode !== 'buy' || lot.status !== 'active') return json({ error: 'Лот недоступен' }, 400);
          if (lot.owner.toLowerCase() === me.toLowerCase()) return json({ error: 'Нельзя купить свой сервер' }, 400);
          if (body.method === 'crypto') {
            if (!env.CRYPTO_PAY_TOKEN) return json({ error: 'Crypto Pay не настроен' }, 500);
            lot.status = 'reserved'; lot.reservedBy = me; lot.reservedUntil = Date.now() + MARKET_PAY_MS;
            await marketSaveLot(env, lot);
            const res = await fetch('https://pay.crypt.bot/api/createInvoice', {
              method: 'POST', headers: { 'Crypto-Pay-API-Token': env.CRYPTO_PAY_TOKEN, 'Content-Type': 'application/json' },
              body: JSON.stringify({ asset: 'USDT', amount: (lot.price / USDT_RATE).toFixed(2), description: `Сервер ${lot.modelName} на бирже`, payload: JSON.stringify({ kind: 'market', lotId: lot.id, u: me }), expires_in: MARKET_PAY_MS / 1000, paid_btn_name: 'openBot', paid_btn_url: 'https://t.me/ServerInvestapp' }),
            });
            const data = await res.json().catch(() => ({}));
            if (!data.ok) { lot.status = 'active'; delete lot.reservedBy; delete lot.reservedUntil; await marketSaveLot(env, lot); return json({ error: 'Ошибка Crypto Pay' }, 500); }
            await env.WITHDRAWALS.put(`crypto_invoice:${data.result.invoice_id}`, JSON.stringify({ invoiceId: data.result.invoice_id, username: me, amountRub: lot.price, status: 'pending', kind: 'market', lotId: lot.id }), { expirationTtl: 60 * 60 * 24 * 3 });
            return json({ ok: true, payUrl: data.result.pay_url, expiresAt: lot.reservedUntil });
          }
          const r = await marketCompleteBuyOffer(env, lot, me, 'balance');
          return r.ok ? json({ ok: true }) : json({ error: r.error }, 400);
        }

        if (path === '/api/market/sell') {
          const lot = await marketGetLot(env, body.lotId);
          if (!lot || lot.bot || lot.mode !== 'sell' || lot.status !== 'active') return json({ error: 'Заявка недоступна' }, 400);
          if (lot.owner.toLowerCase() === me.toLowerCase()) return json({ error: 'Нельзя продать самому себе' }, 400);
          const r = await marketCompleteBuyRequest(env, lot, me, body.serverId);
          return r.ok ? json({ ok: true }) : json({ error: r.error }, 400);
        }

        return json({ error: 'Not found' }, 404);
      }

      // ── ПРОМО ──
      if (path === '/api/promo/activate' && request.method === 'POST') {
        const user = await getSessionUser(env, request);
        if (!user) return json({ error: 'Unauthorized' }, 401);
        const body = await request.json().catch(() => ({}));
        let code = String(body.code || '').trim().toUpperCase();
        const promoIdRaw = await env.WITHDRAWALS.get(`promo_by_code:${code}`);
        if (!promoIdRaw) return json({ error: 'Промокод не найден' }, 404);
        const promoRaw = await env.WITHDRAWALS.get(`promo:${promoIdRaw}`);
        if (!promoRaw) return json({ error: 'Промокод не найден' }, 404);
        const promo = JSON.parse(promoRaw);
        if (!promo.active) return json({ error: 'Промокод не активен' }, 400);
        const userKey = `user:${user.username.toLowerCase()}`;
        const userRaw = await env.WITHDRAWALS.get(userKey);
        if (!userRaw) return json({ error: 'User not found' }, 404);
        const fresh = JSON.parse(userRaw);
        if ((fresh.usedPromos || []).includes(promoIdRaw)) return json({ error: 'Вы уже активировали этот промокод' }, 400);
        if (promo.maxUses > 0 && (promo.usedCount || 0) >= promo.maxUses) return json({ error: 'Лимит активаций исчерпан' }, 400);
        fresh.usedPromos = [...(fresh.usedPromos || []), promoIdRaw];
        const amount = Number(promo.amount) || 0;
        fresh.balance = Math.round(((Number(fresh.balance) || 0) + amount) * 100) / 100;
        await env.WITHDRAWALS.put(userKey, JSON.stringify(fresh));
        promo.usedCount = (promo.usedCount || 0) + 1;
        await env.WITHDRAWALS.put(`promo:${promoIdRaw}`, JSON.stringify(promo));
        await notifyBalance(env, fresh, amount, 'Промокод');
        return json({ ok: true, amount, balance: fresh.balance });
      }

      // ── АДМИНКА ──
      if (path === '/api/admin/login' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const login = String(body.login || '').trim();
        const password = String(body.password || '').trim();
        const expectedLogin = String(env.ADMIN_LOGIN || 'admin').trim();
        const expectedPass = String(env.ADMIN_PASSWORD || '').trim();
        if (!expectedPass) return json({ error: 'ADMIN_PASSWORD не задан в переменных окружения воркера' }, 500);
        if (login.toLowerCase() === expectedLogin.toLowerCase() && password === expectedPass) {
          const token = 'adm_' + crypto.randomUUID();
          await env.WITHDRAWALS.put(`admin_session:${token}`, '1', { expirationTtl: 60 * 60 * 24 });
          return json({ ok: true, token });
        }
        return json({ error: 'Неверный логин или пароль' }, 401);
      }

      if (path === '/api/admin/users' && request.method === 'GET') {
        const users = await getCachedUsers(env);
        const result = users.map(u => ({ ...sanitizeUser(u), referralCount: Number(u.referralCount) || 0 }));
        result.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        return json({ ok: true, users: result });
      }

      if (path === '/api/admin/user/autobump' && request.method === 'POST') {
        const { username, enabled, interval, reward } = await request.json();
        if (!username) return json({ error: 'username required' }, 400);
        const userKey = `user:${username.toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(userKey);
        if (!raw) return json({ error: 'Пользователь не найден' }, 404);
        const user = JSON.parse(raw);
        if (enabled !== undefined) user.autoBump = !!enabled;
        if (interval !== undefined) user.bumpInterval = (Number(interval) === 5) ? 5 : 15;
        if (reward !== undefined) user.bumpReward = !!reward;
        await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
        await invalidateUsersCache(env);
        return json({ ok: true, autoBump: !!user.autoBump, bumpInterval: user.bumpInterval || 15, bumpReward: !!user.bumpReward });
      }

      if (path === '/api/admin/user/verify' && request.method === 'POST') {
        const { username, verified } = await request.json().catch(() => ({}));
        if (!username) return json({ error: 'username required' }, 400);
        const userKey = `user:${String(username).toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(userKey);
        if (!raw) return json({ error: 'Пользователь не найден' }, 404);
        const user = JSON.parse(raw);
        user.verified = !!verified;
        user.verifiedAt = verified ? Date.now() : null;
        await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
        await invalidateUsersCache(env);
        if (user.telegramChatId) {
          await sendSafe(env, 'sendMessage', {
            chat_id: user.telegramChatId,
            parse_mode: 'HTML',
            text: verified
              ? `${pe('ok')}<b>Вы верифицированный пользователь.</b>\n\n${emoji('5361993818373655559', '🔁')}<b>Теперь вам доступны переводы - вывод ваших средств.</b>\n\n${emoji('5467615907519929866', '✈️')}<b>Так же вам доступна смена вашего имени пользователю.</b>`
              : `${pe('info')} <b>Верификация снята.</b> Для возобновления доступа напишите в поддержку.`,
          });
        }
        return json({ ok: true, verified: user.verified });
      }

      if (path === '/api/admin/user/badge' && request.method === 'POST') {
        const { username, badge } = await request.json().catch(() => ({}));
        if (!username) return json({ error: 'username required' }, 400);
        const userKey = `user:${String(username).toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(userKey);
        if (!raw) return json({ error: 'Пользователь не найден' }, 404);
        const user = JSON.parse(raw);
        user.badge = String(badge || '').trim().slice(0, 30);
        await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
        await invalidateUsersCache(env);
        return json({ ok: true, badge: user.badge });
      }

      if (path === '/api/admin/user' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const { username, password, balance, id, displayName, refs, verified, badge, create } = body;
        if (!username) return json({ error: 'Введите логин' }, 400);
        const login = String(username).trim().toLowerCase();
        if (!/^[a-z0-9_]{3,32}$/.test(login)) return json({ error: 'Логин: 3–32 символа, a-z, 0-9, _' }, 400);
        const userKey = `user:${login}`;
        const existing = await env.WITHDRAWALS.get(userKey);

        if (existing && create) return json({ error: 'Пользователь с таким логином уже существует' }, 409);

        if (existing) {
          const user = JSON.parse(existing);
          const before = Number(user.balance) || 0;
          if (password) user.password = String(password);
          if (balance !== undefined) user.balance = Number(balance);
          if (displayName !== undefined) user.displayName = String(displayName).slice(0, 30);
          if (refs !== undefined) user.referralCount = Math.max(0, Number(refs) || 0);
          if (verified !== undefined) { user.verified = !!verified; user.verifiedAt = verified ? Date.now() : null; }
          if (badge !== undefined) user.badge = String(badge || '').trim().slice(0, 30);
          if (!user.refCode) {
            let code = generateRefCode(user.username); let tries = 0;
            while (await env.WITHDRAWALS.get(`refcode:${code}`) && tries < 10) { code = generateRefCode(user.username); tries++; }
            user.refCode = code;
          }
          if (user.transactions && user.transactions.length > 200) user.transactions = user.transactions.slice(-200);
          await ensureWalletAddress(env, user, userKey);
          await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
          await env.WITHDRAWALS.put(`refcode:${user.refCode}`, user.username);
          await invalidateUsersCache(env);
          const delta = Math.round(((Number(user.balance) || 0) - before) * 100) / 100;
          if (delta) await notifyBalance(env, user, delta, delta > 0 ? 'Пополнение' : 'Списание');
          return json({ ok: true, user: sanitizeUser(user) });
        } else {
          if (!password || String(password).length < 6) return json({ error: 'Пароль минимум 6 символов' }, 400);
          let refCode = generateRefCode(login); let tries = 0;
          while (await env.WITHDRAWALS.get(`refcode:${refCode}`) && tries < 10) { refCode = generateRefCode(login); tries++; }
          const newUser = {
            id: id || Date.now(), username: login, password: String(password),
            balance: Number(balance) || 0, transactions: [], servers: [],
            createdAt: Date.now(),
            displayName: displayName ? String(displayName).slice(0, 30) : '',
            referralCount: Math.max(0, Number(refs) || 0),
            refCode,
            verified: !!verified,
            verifiedAt: verified ? Date.now() : null,
            badge: String(badge || '').trim().slice(0, 30),
          };
          await ensureWalletAddress(env, newUser, userKey);
          await env.WITHDRAWALS.put(userKey, JSON.stringify(newUser));
          await env.WITHDRAWALS.put(`refcode:${refCode}`, login);
          await invalidateUsersCache(env);
          return json({ ok: true, user: sanitizeUser(newUser), created: true });
        }
      }

      if (path === '/api/admin/user' && request.method === 'DELETE') {
        const username = url.searchParams.get('username');
        if (!username) return json({ error: 'username required' }, 400);
        const userKey = `user:${username.toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(userKey);
        if (raw) {
          try {
            const user = JSON.parse(raw);
            const metas = await marketListMeta(env);
            for (const m of metas) {
              const lot = await marketGetLot(env, m.id, true);
              if (!lot) continue;
              if (lot.owner.toLowerCase() === user.username.toLowerCase()) {
                if (lot.status === 'active' || lot.status === 'reserved') {
                  lot.status = 'cancelled'; lot.cancelledAt = Date.now();
                  await marketSaveLot(env, lot);
                  if (lot.mode === 'sell' && lot.escrow) {
                    user.balance = r2((Number(user.balance) || 0) + lot.escrow);
                  }
                }
              }
            }
            if (user.refCode) await env.WITHDRAWALS.delete(`refcode:${user.refCode}`);
            if (user.telegramChatId) await env.WITHDRAWALS.delete(`tg_user:${user.telegramChatId}`);
            if (user.walletAddress) await env.WITHDRAWALS.delete(`wallet:${user.walletAddress}`);
            if (user.telegramUsername) await env.WITHDRAWALS.delete(`tg_username:${user.telegramUsername.toLowerCase()}`);
            await env.WITHDRAWALS.delete(`verify_request:${user.username.toLowerCase()}`);
          } catch (e) {}
        }
        await env.WITHDRAWALS.delete(userKey);
        await invalidateUsersCache(env);
        return json({ ok: true });
      }

      if (path === '/api/admin/verification-requests' && request.method === 'GET') {
        const items = await listByPrefix(env, 'verify_request:');
        return json({ ok: true, items });
      }

      if (path === '/api/admin/verification-requests/process' && request.method === 'POST') {
        const { id, action } = await request.json().catch(() => ({}));
        if (!id || !['approve', 'reject'].includes(action)) return json({ error: 'Invalid params' }, 400);
        const username = await env.WITHDRAWALS.get(`verify_request_id:${id}`);
        if (!username) return json({ error: 'Заявка не найдена' }, 404);
        const key = `verify_request:${username.toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(key);
        if (!raw) return json({ error: 'Заявка не найдена' }, 404);
        const req = JSON.parse(raw);
        if (req.status !== 'pending') return json({ error: 'Заявка уже обработана' }, 400);

        req.status = action === 'approve' ? 'approved' : 'rejected';
        req.processedAt = Date.now();
        await env.WITHDRAWALS.put(key, JSON.stringify(req), { expirationTtl: 60 * 60 * 24 * 30 });

        const userKey = `user:${username.toLowerCase()}`;
        const userRaw = await env.WITHDRAWALS.get(userKey);
        if (userRaw) {
          const user = JSON.parse(userRaw);
          user.verified = action === 'approve';
          user.verifiedAt = action === 'approve' ? Date.now() : null;
          await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
          await invalidateUsersCache(env);

          if (user.telegramChatId) {
            if (action === 'approve') {
              await sendSafe(env, 'sendMessage', {
                chat_id: user.telegramChatId,
                parse_mode: 'HTML',
                text: `${pe('ok')}<b>Вы верифицированный пользователь.</b>\n\n${emoji('5361993818373655559', '🔁')}<b>Теперь вам доступны переводы - вывод ваших средств.</b>\n\n${emoji('5467615907519929866', '✈️')}<b>Так же вам доступна смена вашего имени пользователю.</b>`,
              });
            } else {
              await sendSafe(env, 'sendMessage', {
                chat_id: user.telegramChatId,
                parse_mode: 'HTML',
                text: `${pe('no')} <b>Заявка на верификацию отклонена.</b>\nНапишите в поддержку для уточнения деталей.`,
              });
            }
          }
        }
        return json({ ok: true, status: req.status });
      }

      if (path === '/api/admin/verification-requests/ask' && request.method === 'POST') {
        const { id, text } = await request.json().catch(() => ({}));
        if (!id || !text || !text.trim()) return json({ error: 'id и text обязательны' }, 400);
        const username = await env.WITHDRAWALS.get(`verify_request_id:${id}`);
        if (!username) return json({ error: 'Заявка не найдена' }, 404);
        const userKey = `user:${username.toLowerCase()}`;
        const userRaw = await env.WITHDRAWALS.get(userKey);
        if (!userRaw) return json({ error: 'Пользователь не найден' }, 404);
        const user = JSON.parse(userRaw);
        if (!user.telegramChatId) return json({ error: 'У пользователя нет Telegram' }, 400);
        await sendSafe(env, 'sendMessage', {
          chat_id: user.telegramChatId,
          parse_mode: 'HTML',
          text: `${pe('info')} <b>Дополнительная проверка верификации</b>\n\n${esc(text.trim())}\n\n<i>Ответьте на это сообщение или напишите в поддержку.</i>`,
        });
        const key = `verify_request:${username.toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(key);
        if (raw) {
          const req = JSON.parse(raw);
          req.askedAt = Date.now();
          req.askedText = text.trim().slice(0, 500);
          await env.WITHDRAWALS.put(key, JSON.stringify(req), { expirationTtl: 60 * 60 * 24 * 30 });
        }
        return json({ ok: true });
      }

      if (path === '/api/admin/migrate-referrals' && request.method === 'POST') {
        const users = await listByPrefix(env, 'user:');
        const countsByRefCode = {};
        for (const u of users) { const rc = u.referredBy; if (rc) countsByRefCode[rc] = (countsByRefCode[rc] || 0) + 1; }
        let updated = 0;
        for (const u of users) {
          const newCount = countsByRefCode[u.refCode] || 0;
          const oldCount = Number(u.referralCount) || 0;
          if (newCount !== oldCount) { u.referralCount = newCount; await env.WITHDRAWALS.put(`user:${u.username.toLowerCase()}`, JSON.stringify(u)); updated++; }
        }
        await invalidateUsersCache(env);
        return json({ ok: true, total: users.length, updated });
      }

      if (path === '/api/admin/migrate-refcodes' && request.method === 'POST') {
        const users = await listByPrefix(env, 'user:');
        let created = 0, fixed = 0;
        const usedCodes = new Set();
        for (const u of users) if (u.refCode) usedCodes.add(u.refCode);
        for (const u of users) {
          if (!u.username) continue;
          const userKey = `user:${u.username.toLowerCase()}`;
          let changed = false;
          if (!u.refCode) {
            let code; let tries = 0;
            do { code = generateRefCode(u.username); tries++; } while (usedCodes.has(code) && tries < 20);
            usedCodes.add(code); u.refCode = code; changed = true; fixed++;
          }
          const existing = await env.WITHDRAWALS.get(`refcode:${u.refCode}`);
          if (!existing) { await env.WITHDRAWALS.put(`refcode:${u.refCode}`, u.username); created++; }
          if (changed) await env.WITHDRAWALS.put(userKey, JSON.stringify(u));
        }
        await invalidateUsersCache(env);
        return json({ ok: true, total: users.length, fixedRefCodeField: fixed, createdRefcodeKeys: created });
      }

      if (path === '/api/admin/migrate-wallets' && request.method === 'POST') {
        const users = await listByPrefix(env, 'user:');
        let created = 0;
        for (const u of users) {
          if (!u.username) continue;
          const userKey = `user:${u.username.toLowerCase()}`;
          const had = !!u.walletAddress;
          await ensureWalletAddress(env, u, userKey);
          if (!had) created++;
        }
        await invalidateUsersCache(env);
        return json({ ok: true, total: users.length, walletsCreated: created });
      }

      if (path === '/api/admin/migrate-verified' && request.method === 'POST') {
        const users = await listByPrefix(env, 'user:');
        let updated = 0;
        for (const u of users) {
          if (!u.username) continue;
          if (u.verified === undefined) {
            const userKey = `user:${u.username.toLowerCase()}`;
            u.verified = !!u.telegramChatId;
            u.verifiedAt = u.verified ? Date.now() : null;
            await env.WITHDRAWALS.put(userKey, JSON.stringify(u));
            updated++;
          }
        }
        await invalidateUsersCache(env);
        return json({ ok: true, total: users.length, updated });
      }

      if (path === '/api/admin/promo/create' && request.method === 'POST') {
        const { code, amount, maxUses } = await request.json();
        const promoId = 'p_' + Date.now();
        const promo = { id: promoId, code: code.toUpperCase(), amount: Number(amount), maxUses: Number(maxUses) || 0, usedCount: 0, active: true, createdAt: Date.now() };
        await env.WITHDRAWALS.put(`promo:${promoId}`, JSON.stringify(promo));
        await env.WITHDRAWALS.put(`promo_by_code:${code.toUpperCase()}`, promoId);
        return json({ ok: true, promo });
      }

      if (path === '/api/admin/withdrawals' && request.method === 'GET') {
        const result = []; let cursor;
        do {
          const list = await env.WITHDRAWALS.list({ prefix: 'withdraw:', cursor });
          for (const key of list.keys) { const raw = await env.WITHDRAWALS.get(key.name); if (raw) { try { result.push(JSON.parse(raw)); } catch (e) {} } }
          cursor = list.list_complete ? undefined : list.cursor;
        } while (cursor);
        result.sort((a, b) => b.createdAt - a.createdAt);
        return json({ ok: true, items: result });
      }

      if (path === '/api/admin/withdrawals/process' && request.method === 'POST') {
        const { withdrawalId, action } = await jsonBody(request);
        if (!withdrawalId || !['approve', 'reject'].includes(action)) return json({ error: 'Invalid params' }, 400);
        const raw = await env.WITHDRAWALS.get(`withdraw:${withdrawalId}`);
        if (!raw) return json({ error: 'Not found' }, 404);
        const w = JSON.parse(raw);
        if (w.status !== 'pending') return json({ error: 'Already processed' }, 400);

        const userKey = `user:${w.username.toLowerCase()}`;
        const userRaw = await env.WITHDRAWALS.get(userKey);
        if (!userRaw) return json({ error: 'Пользователь не найден' }, 404);
        const user = JSON.parse(userRaw);
        const dateStr = new Date().toLocaleString('ru-RU');

        if (action === 'approve') {
          w.status = 'approved';
          w.processedAt = Date.now();
          user.transactions = user.transactions || [];
          user.transactions.push({ title: `Вывод одобрен (${w.network || 'USDT'})`, amount: Number(w.amount), positive: false, ts: Date.now(), date: dateStr });
          if (user.transactions.length > 200) user.transactions = user.transactions.slice(-200);
          await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
          await invalidateUsersCache(env);
          if (user.telegramChatId) {
            await sendSafe(env, 'sendMessage', {
              chat_id: user.telegramChatId, parse_mode: 'HTML',
              text: `${pe('ok')} <b>Заявка на вывод одобрена.</b>\n\n${pe('sum')} Сумма: <b>${Number(w.amount).toLocaleString('ru-RU')} ₽</b>\n${pe('globe')} Сеть: ${esc(w.network || 'USDT')}\n${pe('key')} Кошелёк: <code>${esc(w.wallet || '—')}</code>`,
            });
          }
        } else {
          w.status = 'rejected';
          w.processedAt = Date.now();
          user.balance = r2((Number(user.balance) || 0) + Number(w.amount));
          user.transactions = user.transactions || [];
          user.transactions.push({ title: `Возврат вывода (отклонено)`, amount: Number(w.amount), positive: true, ts: Date.now(), date: dateStr });
          if (user.transactions.length > 200) user.transactions = user.transactions.slice(-200);
          await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
          await invalidateUsersCache(env);
          if (user.telegramChatId) {
            await sendSafe(env, 'sendMessage', {
              chat_id: user.telegramChatId, parse_mode: 'HTML',
              text: `${pe('no')} <b>Заявка на вывод отклонена.</b>\n\nСумма <b>${Number(w.amount).toLocaleString('ru-RU')} ₽</b> возвращена на баланс.\nНапишите в поддержку для уточнения деталей.`,
            });
          }
        }
        await env.WITHDRAWALS.put(`withdraw:${withdrawalId}`, JSON.stringify(w));
        return json({ ok: true, status: w.status, balance: user.balance });
      }

      if (path === '/api/admin/balance' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const username = String(body.username || '').trim();
        const amount = Number(body.amount);
        const comment = String(body.comment || '').trim().slice(0, 80);
        if (!username || !Number.isFinite(amount) || amount === 0) {
          return json({ error: 'Неверные данные: нужен username и ненулевая сумма' }, 400);
        }
        const ok = await creditUser(env, username, amount, comment || 'Корректировка');
        if (ok) await invalidateUsersCache(env);
        return ok ? json({ ok: true }) : json({ error: 'Пользователь не найден' }, 404);
      }

      if ((path === '/api/admin/server/create' || path === '/api/admin/server/toggle') && request.method === 'POST') {
        const { username, modelId, serverId, status } = await request.json();
        const userKey = `user:${String(username || '').trim().toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(userKey);
        if (!raw) return json({ error: 'Пользователь не найден' }, 404);
        const user = JSON.parse(raw);
        user.servers = user.servers || [];
        const statuses = { rented: 'Арендован', free: 'Свободен', maintenance: 'ТО' };
        if (path.endsWith('create')) {
          const model = SERVER_CATALOG[modelId];
          if (!model) return json({ error: 'Модель не найдена' }, 400);
          user.servers.push({ id: `srv_${crypto.randomUUID()}`, modelId: model.id, name: model.name, specs: model.specs, price: model.price, dailyIncome: model.dailyIncome, status: 'rented', statusText: statuses.rented, createdAt: Date.now() });
        } else {
          const server = user.servers.find(x => String(x.id) === String(serverId));
          if (!server || !statuses[status]) return json({ error: 'Сервер не найден' }, 404);
          server.status = status; server.statusText = statuses[status];
        }
        await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
        await invalidateUsersCache(env);
        return json({ ok: true });
      }

      if (path === '/api/admin/promos' && request.method === 'GET') return json({ ok: true, items: await listByPrefix(env, 'promo:') });

      if (path === '/api/admin/promo' && request.method === 'DELETE') {
        const id = url.searchParams.get('id');
        const raw = await env.WITHDRAWALS.get(`promo:${id}`);
        if (!raw) return json({ error: 'Промокод не найден' }, 404);
        await env.WITHDRAWALS.delete(`promo_by_code:${JSON.parse(raw).code}`);
        await env.WITHDRAWALS.delete(`promo:${id}`);
        return json({ ok: true });
      }

      if (path === '/api/admin/server-requests' && request.method === 'GET') return json({ ok: true, items: await listByPrefix(env, 'serverrequest:') });

      if (path === '/api/admin/server-requests/process' && request.method === 'POST') {
        const { id, action } = await request.json();
        if (!['approve', 'reject'].includes(action)) return json({ error: 'Invalid params' }, 400);
        const res = await processServerRequest(env, id, action === 'approve');
        return json(res, res.ok ? 200 : 400);
      }

      if (path === '/api/admin/message' && request.method === 'POST') {
        const { username, text } = await request.json();
        if (!text || !String(text).trim()) return json({ error: 'Пустой текст' }, 400);
        if (String(text).length > 4096) return json({ error: 'Текст длиннее 4096 символов' }, 400);
        const raw = await env.WITHDRAWALS.get(`user:${String(username).toLowerCase()}`);
        const chatId = raw && JSON.parse(raw).telegramChatId;
        if (!chatId) return json({ error: 'У пользователя нет Telegram' }, 400);
        const res = await tg(env, 'sendMessage', { chat_id: chatId, text: String(text) });
        return res.ok ? json({ ok: true }) : json({ error: res.description }, 400);
      }

      if (path === '/api/admin/broadcast' && request.method === 'POST') {
        const body = await jsonBody(request);
        const text = String(body.text || '').trim();
        if (!text) return json({ error: 'Пустой текст' }, 400);
        if (text.length > 4096) return json({ error: 'Текст длиннее 4096 символов' }, 400);
        const total = await queueBroadcast(env, { method: 'sendMessage', params: { text, parse_mode: 'HTML' } });
        if (total === null) return json({ error: 'Предыдущая рассылка ещё идёт' }, 409);
        await processQueue(env, { maxMs: 20000 });
        return json({ ok: true, queued: total });
      }

      if (path === '/api/admin/market-stats' && request.method === 'GET') {
        const stats = await getMarketStats(env);
        const today = await getMarketStats(env, 'today');
        return json({ ok: true, stats, today });
      }

      if (path === '/api/admin/market-stats/reset' && request.method === 'POST') {
        await env.WITHDRAWALS.delete(MARKET_STATS_KEY);
        return json({ ok: true });
      }

      if (path === '/api/admin/market/purge-bots' && request.method === 'POST') {
        const DB = env.DB;
        let deleted = 0;
        if (DB) {
          const before = await DB.prepare('SELECT COUNT(*) AS n FROM kv').first();
          await DB.prepare("DELETE FROM kv WHERE k LIKE 'market:lot:bot_%' OR k LIKE 'market:lot:mm_%' OR k LIKE 'market:bot:%' OR k LIKE 'user:bot_%' OR k LIKE 'bot_%'").run();
          await DB.prepare("DELETE FROM kv WHERE k LIKE 'contest_%' OR k IN ('site_top_list','cache:leaderboard','contest_fake')").run();
          for (const n of agentUsernames(env)) await DB.prepare('DELETE FROM kv WHERE k = ?').bind(`user:${n}`).run();
          const after = await DB.prepare('SELECT COUNT(*) AS n FROM kv').first();
          deleted = Math.max(0, Number(before?.n || 0) - Number(after?.n || 0));
        }
        await invalidateUsersCache(env);
        return json({ ok: true, deleted });
      }

      if (path === '/api/admin/market/trading' && request.method === 'GET') {
        const raw = await env.WITHDRAWALS.get('market:trading');
        return json({ ok: true, enabled: raw !== '0' });
      }

      if (path === '/api/admin/market/trading' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const enabled = !!body.enabled;
        await env.WITHDRAWALS.put('market:trading', enabled ? '1' : '0');
        return json({ ok: true, enabled });
      }

      return json({ error: 'Not found', path }, 404);
    } catch (err) {
      console.error('Handler error:', err.stack || err.message);
      return json({ error: err.message || 'Server error' }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    if (env.DB) env.WITHDRAWALS = d1KV(env);

    const now = new Date();
    const minutes = now.getUTCMinutes();
    const hours = now.getUTCHours();
    if (hours === 21 && minutes < 5) ctx.waitUntil(accrueDailyIncome(env));
    ctx.waitUntil(processQueue(env, { maxMs: 25000 }));
    ctx.waitUntil(agentTick(env));
  }
};

// ── Утилиты ──
async function jsonBody(request) {
  try { return await request.json(); } catch (e) { return {}; }
}
function agentUsernames(env) {
  return String(env.AGENT_USERNAMES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}
function feeUsername(env) { return String(env.FEE_USERNAME || '').trim().toLowerCase(); }
async function getAgent(env, username) {
  const raw = await env.WITHDRAWALS.get(`user:${String(username).toLowerCase()}`);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
async function saveAgent(env, user) {
  if (!user?.username) return;
  await env.WITHDRAWALS.put(`user:${user.username.toLowerCase()}`, JSON.stringify(user));
  await invalidateUsersCache(env);
}
async function creditFee(env, amount) {
  const u = feeUsername(env);
  if (!u || !(amount > 0)) return;
  const raw = await env.WITHDRAWALS.get(`user:${u}`);
  if (!raw) return;
  try {
    const user = JSON.parse(raw);
    user.balance = r2((Number(user.balance) || 0) + amount);
    user.transactions = user.transactions || [];
    user.transactions.push({ title: 'Комиссия биржи', amount: r2(amount), positive: true, ts: Date.now(), date: new Date().toLocaleString('ru-RU') });
    if (user.transactions.length > 200) user.transactions = user.transactions.slice(-200);
    await env.WITHDRAWALS.put(`user:${u}`, JSON.stringify(user));
  } catch (e) {}
}

async function marketAuth(request, env) {
  const token = getToken(request); if (!token) return null;
  const sRaw = await env.WITHDRAWALS.get(`session:${token}`); if (!sRaw) return null;
  let session; try { session = JSON.parse(sRaw); } catch (e) { return null; }
  if (Number(session.expiresAt) < Date.now()) return null;
  const key = `user:${session.username.toLowerCase()}`;
  const raw = await env.WITHDRAWALS.get(key); if (!raw) return null;
  return { key, user: JSON.parse(raw) };
}
function txPush(user, title, amount, positive) {
  user.transactions = user.transactions || [];
  user.transactions.push({ title, amount: r2(Math.abs(amount)), positive, ts: Date.now(), date: new Date().toLocaleString('ru-RU') });
  if (user.transactions.length > 200) user.transactions = user.transactions.slice(-200);
}
async function marketSaveLot(env, lot) {
  const opts = {};
  await env.WITHDRAWALS.put(`market:lot:${lot.id}`, JSON.stringify(lot), opts);
}
async function marketGetLot(env, id, raw = false) {
  const t = await env.WITHDRAWALS.get(`market:lot:${id}`); if (!t) return null;
  const lot = JSON.parse(t);
  if (!raw && lot.status === 'reserved' && (lot.reservedUntil || 0) < Date.now()) {
    lot.status = 'active'; delete lot.reservedBy; delete lot.reservedUntil;
    await marketSaveLot(env, lot);
  }
  return lot;
}
async function marketListMeta(env) {
  const out = []; let cursor;
  do {
    const r = await env.WITHDRAWALS.list({ prefix: 'market:lot:', cursor });
    for (const k of r.keys) out.push({ id: k.name.slice('market:lot:'.length), ...(k.metadata || {}) });
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return out;
}
async function marketLotView(env, lot, cache) {
  if (lot.bot) return null;
  let o = cache[lot.owner];
  if (o === undefined) {
    const raw = await env.WITHDRAWALS.get(`user:${lot.owner.toLowerCase()}`);
    o = cache[lot.owner] = raw ? JSON.parse(raw) : null;
  }
  return {
    id: lot.id, mode: lot.mode, status: lot.status, modelId: lot.modelId, modelName: lot.modelName, specs: lot.specs,
    dailyIncome: lot.dailyIncome, price: lot.price, createdAt: lot.createdAt, soldAt: lot.soldAt || null,
    seller: randomAlias(lot.id || lot.owner || ''),
    sellerVerified: !!o?.verified,
    sellerBadge: '',
    sellerDeals: 0,
    methods: lot.mode === 'buy' ? ['balance', 'crypto'] : ['balance'],
    payMinutes: Math.round((lot.payMs || MARKET_PAY_MS) / 60000),
    agent: false,
  };
}
async function marketNotify(env, user, text) {
  if (user?.telegramChatId) await sendSafe(env, 'sendMessage', { chat_id: user.telegramChatId, parse_mode: 'HTML', text });
}

/* ═══ СТАТИСТИКА БИРЖИ ═══ */
async function getMarketStats(env, scope = 'all') {
  let key = MARKET_STATS_KEY;
  if (scope === 'today') {
    const msk = new Date(Date.now() + 3 * 3600 * 1000);
    key = MARKET_STATS_DAILY_PREFIX + msk.toISOString().slice(0, 10);
  }
  const raw = await env.WITHDRAWALS.get(key);
  const empty = { deals: 0, volume: 0, fee: 0, userVolume: 0, agentVolume: 0, userDeals: 0, agentDeals: 0, updatedAt: 0 };
  if (!raw) return empty;
  try { return { ...empty, ...JSON.parse(raw) }; } catch (e) { return empty; }
}
async function bumpMarketStats(env, { price, agentInvolved = false }) {
  const fee = r2(Number(price) * MARKET_FEE);
  const volume = r2(Number(price));
  const patch = {
    userVolume: agentInvolved ? 0 : volume,
    agentVolume: agentInvolved ? volume : 0,
    userDeals: agentInvolved ? 0 : 1,
    agentDeals: agentInvolved ? 1 : 0,
  };
  const apply = async (key, today) => {
    const cur = await getMarketStats(env, today ? 'today' : 'all');
    const next = {
      deals: cur.deals + 1,
      volume: r2(cur.volume + volume),
      fee: r2(cur.fee + fee),
      userVolume: r2(cur.userVolume + patch.userVolume),
      agentVolume: r2(cur.agentVolume + patch.agentVolume),
      userDeals: cur.userDeals + patch.userDeals,
      agentDeals: cur.agentDeals + patch.agentDeals,
      updatedAt: Date.now(),
    };
    const opts = {};
    if (today) opts.expirationTtl = STATS_DAY_TTL_S;
    await env.WITHDRAWALS.put(key, JSON.stringify(next), opts);
  };
  await apply(MARKET_STATS_KEY, false);
  const msk = new Date(Date.now() + 3 * 3600 * 1000);
  await apply(MARKET_STATS_DAILY_PREFIX + msk.toISOString().slice(0, 10), true);
}

/* ═══ ПОКУПКА У ПОЛЬЗОВАТЕЛЯ/АГЕНТА ═══ */
async function marketCompleteBuyOffer(env, lot, buyerName, via) {
  const bKey = `user:${buyerName.toLowerCase()}`;
  const bRaw = await env.WITHDRAWALS.get(bKey);
  if (!bRaw) return { ok: false, error: 'Покупатель не найден' };
  const buyer = JSON.parse(bRaw);

  const sKey = `user:${lot.owner.toLowerCase()}`;
  const sRaw = await env.WITHDRAWALS.get(sKey);
  if (!sRaw) return { ok: false, error: 'Продавец не найден' };
  const seller = JSON.parse(sRaw);
  const idx = (seller.servers || []).findIndex(x => String(x.id) === String(lot.serverId));
  if (idx < 0) return { ok: false, error: 'Сервер больше недоступен' };

  const need = r2(lot.price + lot.price * MARKET_FEE);
  if ((Number(buyer.balance) || 0) < need) return { ok: false, error: 'Недостаточно средств' };
  buyer.balance = r2(buyer.balance - need);
  txPush(buyer, `Биржа: покупка ${lot.modelName}`, lot.price, false);

  const [srv] = seller.servers.splice(idx, 1);
  delete srv.locked;
  buyer.servers = buyer.servers || [];
  buyer.servers.push({ ...srv, id: `srv_${crypto.randomUUID()}`, boughtAt: Date.now(), fromMarket: true });

  seller.balance = r2((Number(seller.balance) || 0) + lot.price);
  txPush(seller, `Биржа: продажа ${lot.modelName}`, lot.price, true);
  seller.marketDeals = (seller.marketDeals || 0) + 1;
  buyer.marketDeals = (buyer.marketDeals || 0) + 1;

  lot.status = 'sold'; lot.soldAt = Date.now(); lot.counterparty = buyer.username;
  delete lot.reservedBy; delete lot.reservedUntil;

  await marketSaveLot(env, lot);
  await Promise.all([
    env.WITHDRAWALS.put(sKey, JSON.stringify(seller)),
    env.WITHDRAWALS.put(bKey, JSON.stringify(buyer)),
  ]);
  await invalidateUsersCache(env);
  await bumpMarketStats(env, { price: lot.price, agentInvolved: !!lot.agent });
  await creditFee(env, r2(lot.price * MARKET_FEE));
  await marketNotify(env, seller, `${pe('server')} <b>Сервер продан на бирже</b>\n${pe('money')} <b>${esc(lot.modelName)}</b> — +${lot.price.toLocaleString('ru-RU')} ₽`);
  await marketNotify(env, buyer, `${pe('server')} <b>Сервер куплен на бирже</b>\n${pe('money')} <b>${esc(lot.modelName)}</b> — ${lot.price.toLocaleString('ru-RU')} ₽`);
  return { ok: true };
}

/* ═══ ПРОДАЖА ПО ЗАЯВКЕ ═══ */
async function marketCompleteBuyRequest(env, lot, sellerName, serverId) {
  const sKey = `user:${sellerName.toLowerCase()}`;
  const sRaw = await env.WITHDRAWALS.get(sKey);
  if (!sRaw) return { ok: false, error: 'Пользователь не найден' };
  const seller = JSON.parse(sRaw);

  const srvIdx = serverId
    ? (seller.servers || []).findIndex(x => String(x.id) === String(serverId) && !x.locked)
    : (seller.servers || []).findIndex(x => x.modelId === lot.modelId && !x.locked);
  if (srvIdx < 0) return { ok: false, error: `Нет свободного сервера ${lot.modelName}` };

  const rKey = `user:${lot.owner.toLowerCase()}`;
  const rRaw = await env.WITHDRAWALS.get(rKey);
  if (!rRaw) return { ok: false, error: 'Покупатель не найден' };
  const requester = JSON.parse(rRaw);

  const net = r2(lot.price * (1 - MARKET_FEE));
  const [srv] = seller.servers.splice(srvIdx, 1);
  delete srv.locked;

  requester.servers = requester.servers || [];
  requester.servers.push({ ...srv, id: `srv_${crypto.randomUUID()}`, boughtAt: Date.now(), fromMarket: true });
  requester.marketDeals = (requester.marketDeals || 0) + 1;

  seller.balance = r2((Number(seller.balance) || 0) + net);
  txPush(seller, `Биржа: продажа ${lot.modelName}`, net, true);
  seller.marketDeals = (seller.marketDeals || 0) + 1;

  lot.status = 'sold'; lot.soldAt = Date.now(); lot.counterparty = seller.username;
  await marketSaveLot(env, lot);
  await Promise.all([
    env.WITHDRAWALS.put(rKey, JSON.stringify(requester)),
    env.WITHDRAWALS.put(sKey, JSON.stringify(seller)),
  ]);
  await invalidateUsersCache(env);
  await bumpMarketStats(env, { price: lot.price, agentInvolved: !!lot.agent || !!requester.agent });
  await creditFee(env, r2(lot.price * MARKET_FEE));
  await marketNotify(env, requester, `${pe('server')} <b>Ваша заявка исполнена</b>\n${pe('money')} <b>${esc(lot.modelName)}</b> — ${lot.price.toLocaleString('ru-RU')} ₽`);
  await marketNotify(env, seller, `${pe('server')} <b>Сервер продан на бирже</b>\n${pe('money')} <b>${esc(lot.modelName)}</b> — +${net.toLocaleString('ru-RU')} ₽ (после комиссии 1,8%)`);
  return { ok: true };
}

async function marketOnCryptoPaid(env, inv) {
  const lot = await marketGetLot(env, inv.lotId, true);
  const refund = () => creditUser(env, inv.username, inv.amountRub, 'Возврат: биржа');
  if (!lot || lot.bot || lot.status !== 'reserved' || lot.reservedBy !== inv.username || (lot.reservedUntil || 0) <= Date.now()) {
    return refund();
  }
  const r = await marketCompleteBuyOffer(env, lot, inv.username, 'crypto');
  if (!r.ok) await refund();
}

/* ═══ АГЕНТЫ ═══ */
function agentCanBuy(agent, username) {
  if (String(username).toLowerCase() === 'tg_576016_pal') {
    const free = (agent.servers || []).filter(s => s.status === 'rented' && !s.locked).length;
    if (free > 0) return false;
  }
  return true;
}
function agentFreeModelsForSale(agent) {
  const set = new Set();
  for (const s of agent.servers || []) {
    if (s.status === 'rented' && !s.locked) set.add(s.modelId);
  }
  return [...set];
}
function agentPickServer(agent, modelId) {
  return (agent.servers || []).find(s => s.modelId === modelId && s.status === 'rented' && !s.locked);
}

async function marketCancelLot(env, lot, reason = 'cancelled') {
  if (!lot || (lot.status !== 'active' && lot.status !== 'reserved')) return;
  lot.status = 'cancelled';
  lot.cancelledAt = Date.now();
  lot.cancelReason = reason;
  await marketSaveLot(env, lot);

  const uKey = `user:${String(lot.owner).toLowerCase()}`;
  const uRaw = await env.WITHDRAWALS.get(uKey);
  if (!uRaw) return;
  try {
    const u = JSON.parse(uRaw);
    if (lot.mode === 'buy' && lot.serverId) {
      const s = (u.servers || []).find(x => String(x.id) === String(lot.serverId));
      if (s) delete s.locked;
    } else if (lot.mode === 'sell' && lot.escrow) {
      u.balance = r2((Number(u.balance) || 0) + Number(lot.escrow));
      txPush(u, 'Биржа: возврат заморозки', lot.escrow, true);
    }
    await env.WITHDRAWALS.put(uKey, JSON.stringify(u));
    await invalidateUsersCache(env);
  } catch (e) {}
}

async function marketCleanupStale(env) {
  const now = Date.now();
  let metas;
  try { metas = await marketListMeta(env); } catch (e) { return; }
  for (const m of metas) {
    if (m.s !== 'active' && m.s !== 'reserved') continue;
    const isReservedExpired = m.s === 'reserved' && (m.ru || 0) < now;
    const isStale = (m.c || 0) < now - LOT_STALE_MS;
    if (!isReservedExpired && !isStale) continue;
    const lot = await marketGetLot(env, m.id, true);
    if (!lot) continue;
    if (lot.status !== 'active' && lot.status !== 'reserved') continue;
    await marketCancelLot(env, lot, isReservedExpired ? 'reserved_expired' : 'stale');
  }
}

async function agentTick(env) {
  const tradingRaw = await env.WITHDRAWALS.get('market:trading');
  if (tradingRaw === '0') return;

  await marketCleanupStale(env);

  const agentsNames = agentUsernames(env);
  if (!agentsNames.length) return;

  const agents = [];
  for (const name of agentsNames) {
    const a = await getAgent(env, name);
    if (a) agents.push(a);
  }
  if (!agents.length) return;

  const isAgent = name => agentsNames.includes(String(name).toLowerCase());

  let trades = 0;
  let tickFee = 0;

  const metas = await marketListMeta(env);
  const activeLots = metas.filter(x => !x.bot && x.s === 'active');

  const agentSellLots = activeLots.filter(x => x.m === 'sell' && isAgent(x.o));
  let slotHolder = agentSellLots.length ? agentSellLots[0].o : null;

  for (const agent of agents) {
    const mineActive = activeLots.filter(x => String(x.o).toLowerCase() === agent.username.toLowerCase());
    if (mineActive.length >= AGENT_LOTS_TARGET) continue;

    const freeModels = agentFreeModelsForSale(agent);
    if (!freeModels.length) continue;

    const modelId = freeModels[Math.floor(Math.random() * freeModels.length)];
    const model = SERVER_CATALOG[modelId];
    if (!model) continue;
    const srv = agentPickServer(agent, modelId);
    if (!srv) continue;

    const markup = AGENT_SELL_MIN_MARKUP + Math.random() * (AGENT_SELL_MAX_MARKUP - AGENT_SELL_MIN_MARKUP);
    const price = r2(Math.round(model.price * (1 + markup) / 100) * 100);
    const id = `lot_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const lot = {
      id, mode: 'buy', status: 'active', owner: agent.username, agent: true,
      modelId: model.id, modelName: model.name, specs: model.specs, dailyIncome: model.dailyIncome,
      price, createdAt: Date.now(), payMs: MARKET_PAY_OPTIONS_MS[0], serverId: srv.id,
    };
    srv.locked = `market:${id}`;
    await saveAgent(env, agent);
    await marketSaveLot(env, lot);
    activeLots.push({ id, m: 'buy', s: 'active', o: agent.username, mid: model.id, p: price, c: Date.now() });
  }

  if (!slotHolder) {
    for (const agent of agents) {
      if (!agentCanBuy(agent, agent.username)) continue;
      const models = AGENT_MODELS_FOR_BUY.filter(id => SERVER_CATALOG[id]);
      const modelId = models[Math.floor(Math.random() * models.length)];
      const model = SERVER_CATALOG[modelId];
      if (!model) continue;
      const minPrice = r2(model.price * (1 + AGENT_BUY_MIN_MARKUP));
      const maxPrice = r2(model.price * (1 + AGENT_BUY_MAX_MARKUP));
      const price = r2(Math.round((minPrice + Math.random() * (maxPrice - minPrice)) / 100) * 100);
      if ((Number(agent.balance) || 0) < price) continue;
      const id = `lot_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      agent.balance = r2(agent.balance - price);
      txPush(agent, `Биржа: заморозка под заявку ${model.name}`, price, false);
      const lot = {
        id, mode: 'sell', status: 'active', owner: agent.username, agent: true,
        modelId: model.id, modelName: model.name, specs: model.specs, dailyIncome: model.dailyIncome,
        price, createdAt: Date.now(), payMs: MARKET_PAY_OPTIONS_MS[0], escrow: price,
      };
      await saveAgent(env, agent);
      await marketSaveLot(env, lot);
      activeLots.push({ id, m: 'sell', s: 'active', o: agent.username, mid: model.id, p: price, c: Date.now() });
      slotHolder = agent.username;
      break;
    }
  }

  if (slotHolder) {
    const sellLots = activeLots.filter(x => x.m === 'sell' && String(x.o).toLowerCase() === slotHolder.toLowerCase());
    const buyLots  = activeLots.filter(x => x.m === 'buy' && String(x.o).toLowerCase() !== slotHolder.toLowerCase());

    for (const sl of sellLots) {
      if (trades >= AGENT_MAX_TRADES_PER_RUN) break;
      const buyerAgent = agents.find(a => a.username.toLowerCase() === String(sl.o).toLowerCase());
      if (!buyerAgent) continue;
      const match = buyLots.find(b => b.mid === sl.mid && b.p <= sl.p);
      if (!match) continue;
      const lot = await marketGetLot(env, match.id, true);
      const buyLot = await marketGetLot(env, sl.id, true);
      if (!lot || !buyLot || lot.status !== 'active' || buyLot.status !== 'active') continue;
      const price = Number(lot.price) || 0;
      const fee = r2(price * MARKET_FEE);
      const need = r2(price + fee);
      if ((Number(buyerAgent.balance) || 0) < need) continue;
      const model = SERVER_CATALOG[lot.modelId];
      if (!model) continue;
      if (price > model.price * (1 + AGENT_BUY_MAX_MARKUP)) continue;
      const sellerKey = `user:${lot.owner.toLowerCase()}`;
      const sellerRaw = await env.WITHDRAWALS.get(sellerKey);
      if (!sellerRaw) continue;
      const seller = JSON.parse(sellerRaw);
      const srvIdx = (seller.servers || []).findIndex(x => String(x.id) === String(lot.serverId));
      if (srvIdx < 0) continue;
      const [srv] = seller.servers.splice(srvIdx, 1);
      delete srv.locked;
      const sellerNet = r2(price - fee);
      seller.balance = r2((Number(seller.balance) || 0) + sellerNet);
      txPush(seller, `Биржа: продажа ${lot.modelName}`, sellerNet, true);
      seller.marketDeals = (seller.marketDeals || 0) + 1;
      buyerAgent.servers = buyerAgent.servers || [];
      buyerAgent.servers.push({ ...srv, id: `srv_${crypto.randomUUID()}`, boughtAt: Date.now(), fromMarket: true });
      buyerAgent.balance = r2(buyerAgent.balance - need);
      txPush(buyerAgent, `Биржа: покупка ${lot.modelName}`, price, false);
      buyerAgent.marketDeals = (buyerAgent.marketDeals || 0) + 1;
      lot.status = 'sold'; lot.soldAt = Date.now(); lot.counterparty = buyerAgent.username;
      buyLot.status = 'sold'; buyLot.soldAt = Date.now(); buyLot.counterparty = seller.username;
      await marketSaveLot(env, lot);
      await marketSaveLot(env, buyLot);
      await env.WITHDRAWALS.put(sellerKey, JSON.stringify(seller));
      await saveAgent(env, buyerAgent);
      await invalidateUsersCache(env);
      await bumpMarketStats(env, { price, agentInvolved: true });
      tickFee = r2(tickFee + fee);
      await marketNotify(env, seller, `${pe('server')} <b>Ваш сервер купили на бирже</b>\n${pe('money')} <b>${esc(lot.modelName)}</b> — +${sellerNet.toLocaleString('ru-RU')} ₽`);
      trades++;
    }
  }

  const userSellLots = activeLots.filter(x => x.m === 'sell' && !isAgent(x.o));
  const agentBuyLotsNow = activeLots.filter(x => x.m === 'buy' && isAgent(x.o));
  for (const usl of userSellLots) {
    if (trades >= AGENT_MAX_TRADES_PER_RUN) break;
    const match = agentBuyLotsNow.find(b => b.mid === usl.mid && String(b.o).toLowerCase() !== String(usl.o).toLowerCase());
    if (!match) continue;
    const lot = await marketGetLot(env, usl.id, true);
    const agentLot = await marketGetLot(env, match.id, true);
    if (!lot || !agentLot || lot.status !== 'active' || agentLot.status !== 'active') continue;
    const price = Number(lot.escrow || lot.price) || 0;
    if (price <= 0) continue;
    const sellerAgent = agents.find(a => a.username.toLowerCase() === String(agentLot.owner).toLowerCase());
    if (!sellerAgent) continue;
    const srvIdx = (sellerAgent.servers || []).findIndex(s => String(s.id) === String(agentLot.serverId) && !s.locked);
    if (srvIdx < 0) continue;
    const [srv] = sellerAgent.servers.splice(srvIdx, 1);
    delete srv.locked;
    const net = r2(price * (1 - MARKET_FEE));
    sellerAgent.balance = r2((Number(sellerAgent.balance) || 0) + net);
    txPush(sellerAgent, `Биржа: продажа ${lot.modelName}`, net, true);
    sellerAgent.marketDeals = (sellerAgent.marketDeals || 0) + 1;
    const buyerKey = `user:${lot.owner.toLowerCase()}`;
    const buyerRaw = await env.WITHDRAWALS.get(buyerKey);
    if (!buyerRaw) continue;
    const buyer = JSON.parse(buyerRaw);
    buyer.servers = buyer.servers || [];
    buyer.servers.push({ ...srv, id: `srv_${crypto.randomUUID()}`, boughtAt: Date.now(), fromMarket: true });
    buyer.marketDeals = (buyer.marketDeals || 0) + 1;
    await env.WITHDRAWALS.put(buyerKey, JSON.stringify(buyer));
    lot.status = 'sold'; lot.soldAt = Date.now(); lot.counterparty = sellerAgent.username;
    agentLot.status = 'sold'; agentLot.soldAt = Date.now(); agentLot.counterparty = buyer.username;
    await marketSaveLot(env, lot);
    await marketSaveLot(env, agentLot);
    await saveAgent(env, sellerAgent);
    await invalidateUsersCache(env);
    await bumpMarketStats(env, { price, agentInvolved: true });
    tickFee = r2(tickFee + r2(price * MARKET_FEE));
    await marketNotify(env, buyer, `${pe('server')} <b>Ваша заявка исполнена</b>\n${pe('money')} <b>${esc(lot.modelName)}</b> — ${price.toLocaleString('ru-RU')} ₽`);
    trades++;
  }

  const forceCutoff = Date.now() - AGENT_FORCE_WINDOW_MS;
  const staleMetas = activeLots.filter(x => (x.c || 0) <= forceCutoff);
  for (const m of staleMetas) {
    if (trades >= AGENT_MAX_TRADES_PER_RUN) break;
    const lot = await marketGetLot(env, m.id, true);
    if (!lot || lot.bot || lot.status !== 'active') continue;

    if (lot.mode === 'buy') {
      if (!AGENT_MODELS_FOR_BUY.includes(lot.modelId)) continue;
      const model = SERVER_CATALOG[lot.modelId];
      if (!model) continue;
      const price = Number(lot.price) || 0;
      const fee = r2(price * MARKET_FEE);
      const need = r2(price + fee);
      if (price > model.price * (1 + AGENT_BUY_MAX_MARKUP)) continue;
      let buyerAgent = null;
      for (const a of agents) {
        if (a.username.toLowerCase() === lot.owner.toLowerCase()) continue;
        if (!agentCanBuy(a, a.username)) continue;
        if ((Number(a.balance) || 0) < need) continue;
        buyerAgent = a;
        break;
      }
      if (!buyerAgent) continue;
      const sellerKey = `user:${lot.owner.toLowerCase()}`;
      const sellerRaw = await env.WITHDRAWALS.get(sellerKey);
      if (!sellerRaw) continue;
      const seller = JSON.parse(sellerRaw);
      const srvIdx = (seller.servers || []).findIndex(x => String(x.id) === String(lot.serverId));
      if (srvIdx < 0) continue;
      const [srv] = seller.servers.splice(srvIdx, 1);
      delete srv.locked;
      const sellerNet = r2(price - fee);
      seller.balance = r2((Number(seller.balance) || 0) + sellerNet);
      txPush(seller, `Биржа: продажа ${lot.modelName}`, sellerNet, true);
      seller.marketDeals = (seller.marketDeals || 0) + 1;
      buyerAgent.servers = buyerAgent.servers || [];
      buyerAgent.servers.push({ ...srv, id: `srv_${crypto.randomUUID()}`, boughtAt: Date.now(), fromMarket: true });
      buyerAgent.balance = r2(buyerAgent.balance - need);
      txPush(buyerAgent, `Биржа: покупка ${lot.modelName} (5 мин)`, price, false);
      buyerAgent.marketDeals = (buyerAgent.marketDeals || 0) + 1;
      lot.status = 'sold'; lot.soldAt = Date.now(); lot.counterparty = buyerAgent.username;
      await marketSaveLot(env, lot);
      await env.WITHDRAWALS.put(sellerKey, JSON.stringify(seller));
      await saveAgent(env, buyerAgent);
      await invalidateUsersCache(env);
      await bumpMarketStats(env, { price, agentInvolved: true });
      tickFee = r2(tickFee + fee);
      await marketNotify(env, seller, `${pe('server')} <b>Ваш сервер купили на бирже</b>\n${pe('money')} <b>${esc(lot.modelName)}</b> — +${sellerNet.toLocaleString('ru-RU')} ₽`);
      trades++;
      continue;
    }

    if (lot.mode === 'sell') {
      if (!AGENT_MODELS_FOR_BUY.includes(lot.modelId)) continue;
      const model = SERVER_CATALOG[lot.modelId];
      if (!model) continue;
      const price = Number(lot.escrow || lot.price) || 0;
      if (price < model.price * (1 + AGENT_BUY_MIN_MARKUP)) continue;
      let sellerAgent = null;
      for (const a of agents) {
        if (a.username.toLowerCase() === lot.owner.toLowerCase()) continue;
        const srv = (a.servers || []).find(s => s.modelId === lot.modelId && s.status === 'rented' && !s.locked);
        if (!srv) continue;
        sellerAgent = a;
        break;
      }
      if (!sellerAgent) continue;
      const srvIdx = (sellerAgent.servers || []).findIndex(s => s.modelId === lot.modelId && s.status === 'rented' && !s.locked);
      if (srvIdx < 0) continue;
      const [srv] = sellerAgent.servers.splice(srvIdx, 1);
      delete srv.locked;
      const net = r2(price * (1 - MARKET_FEE));
      sellerAgent.balance = r2((Number(sellerAgent.balance) || 0) + net);
      txPush(sellerAgent, `Биржа: продажа ${lot.modelName}`, net, true);
      sellerAgent.marketDeals = (sellerAgent.marketDeals || 0) + 1;
      const buyerKey = `user:${lot.owner.toLowerCase()}`;
      const buyerRaw = await env.WITHDRAWALS.get(buyerKey);
      if (!buyerRaw) continue;
      const buyer = JSON.parse(buyerRaw);
      buyer.servers = buyer.servers || [];
      buyer.servers.push({ ...srv, id: `srv_${crypto.randomUUID()}`, boughtAt: Date.now(), fromMarket: true });
      buyer.marketDeals = (buyer.marketDeals || 0) + 1;
      await env.WITHDRAWALS.put(buyerKey, JSON.stringify(buyer));
      lot.status = 'sold'; lot.soldAt = Date.now(); lot.counterparty = sellerAgent.username;
      await marketSaveLot(env, lot);
      await saveAgent(env, sellerAgent);
      await invalidateUsersCache(env);
      await bumpMarketStats(env, { price, agentInvolved: true });
      tickFee = r2(tickFee + r2(price * MARKET_FEE));
      await marketNotify(env, buyer, `${pe('server')} <b>Ваша заявка исполнена</b>\n${pe('money')} <b>${esc(lot.modelName)}</b> — ${price.toLocaleString('ru-RU')} ₽`);
      trades++;
      continue;
    }
  }

  if (tickFee > 0) await creditFee(env, tickFee);
}

// ── Telegram Stars ──
async function ensureStarsWebhook(env, origin) {
  const flag = 'wh_stars_v1';
  if (await env.WITHDRAWALS.get(flag)) return;
  const info = await tg(env, 'getWebhookInfo', {});
  const allowed = info?.result?.allowed_updates || [];
  if (info?.result?.url !== `${origin}/webhook` || !allowed.includes('pre_checkout_query')) {
    await tg(env, 'setWebhook', { url: `${origin}/webhook`, secret_token: await webhookSecret(env), allowed_updates: ['message', 'callback_query', 'pre_checkout_query'] });
  }
  await env.WITHDRAWALS.put(flag, '1', { expirationTtl: 60 * 60 * 6 });
}

async function handleStarsPayment(env, sp) {
  if (!sp || sp.currency !== 'XTR') return;
  const chargeKey = `stars_paid:${sp.telegram_payment_charge_id}`;
  if (await env.WITHDRAWALS.get(chargeKey)) return;
  await env.WITHDRAWALS.put(chargeKey, '1', { expirationTtl: 60 * 60 * 24 * 365 });
  let p; try { p = JSON.parse(sp.invoice_payload || '{}'); } catch (e) { return; }
  if (!p.u) return;
  const rubles = Math.round(Number(sp.total_amount) * STARS_RATE * 100) / 100;
  const ok = await creditUser(env, p.u, rubles, 'Пополнение Telegram Stars');
  if (ok) await invalidateUsersCache(env);
}

// ── Утилиты ──
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}
function getToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  return auth.slice(7).trim() || null;
}
function generateToken() { return 'tkn_' + Date.now() + '_' + Math.random().toString(36).slice(2, 12); }
function sanitizeUser(user) { if (!user) return user; const copy = { ...user }; delete copy.password; return copy; }
function generateRefCode(username) {
  const clean = String(username || 'USER').replace(/^tg_/i, '').replace(/[^a-zA-Z0-9]/g, '');
  const base = (clean || 'USER').slice(0, 4).toUpperCase();
  return base + Math.floor(1000 + Math.random() * 9000);
}
async function countReferrals(env, refCode) {
  if (!refCode) return 0;
  const ownerUsername = await env.WITHDRAWALS.get(`refcode:${refCode}`);
  if (!ownerUsername) return 0;
  const raw = await env.WITHDRAWALS.get(`user:${ownerUsername.toLowerCase()}`);
  if (!raw) return 0;
  try { return Number(JSON.parse(raw).referralCount) || 0; } catch (e) { return 0; }
}
async function getCachedUsers(env, force = false) {
  if (!force) {
    const cached = await env.WITHDRAWALS.get(CACHE_USERS_KEY, { type: 'json' });
    if (cached && Date.now() - cached.ts < CACHE_USERS_TTL) return cached.items || [];
  }
  const items = []; let cursor;
  do {
    const list = await env.WITHDRAWALS.list({ prefix: 'user:', cursor });
    for (const k of list.keys) {
      const raw = await env.WITHDRAWALS.get(k.name);
      if (raw) { try { items.push(JSON.parse(raw)); } catch (e) {} }
    }
    cursor = list.list_complete ? undefined : list.cursor;
  } while (cursor);
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  await env.WITHDRAWALS.put(CACHE_USERS_KEY, JSON.stringify({ ts: Date.now(), items }));
  return items;
}
async function invalidateUsersCache(env) {
  await env.WITHDRAWALS.delete(CACHE_USERS_KEY);
}

/* ═══ WALLET ═══ */
function generateWalletAddress() {
  const bytes = crypto.getRandomValues(new Uint8Array(WALLET_LEN));
  let s = WALLET_PREFIX;
  for (let i = 0; i < WALLET_LEN; i++) s += WALLET_ALPHABET[bytes[i] % WALLET_ALPHABET.length];
  return s;
}
function isValidWalletAddress(addr) {
  return WALLET_RE.test(String(addr || '').trim().toUpperCase());
}
async function ensureWalletAddress(env, user, userKey) {
  if (user.walletAddress && isValidWalletAddress(user.walletAddress)) {
    const existing = await env.WITHDRAWALS.get(`wallet:${user.walletAddress}`);
    if (!existing) await env.WITHDRAWALS.put(`wallet:${user.walletAddress}`, user.username);
    return user.walletAddress;
  }
  let addr; let tries = 0;
  do { addr = generateWalletAddress(); tries++; } while (await env.WITHDRAWALS.get(`wallet:${addr}`) && tries < 10);
  user.walletAddress = addr;
  await env.WITHDRAWALS.put(`wallet:${addr}`, user.username);
  await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
  return addr;
}

async function creditUser(env, username, amount, title, silent = false) {
  const userKey = `user:${username.toLowerCase()}`;
  const userRaw = await env.WITHDRAWALS.get(userKey);
  if (!userRaw) return false;
  const user = JSON.parse(userRaw);
  const prevBalance = Number(user.balance) || 0;
  user.balance = Math.round((prevBalance + Number(amount)) * 100) / 100;
  user.transactions = user.transactions || [];
  user.transactions.push({ title, amount: Math.abs(Number(amount)), positive: Number(amount) > 0, ts: Date.now(), date: new Date().toLocaleString('ru-RU') });
  if (user.transactions.length > 200) user.transactions = user.transactions.slice(-200);
  await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
  if (!silent) await notifyBalance(env, user, Number(amount), Number(amount) > 0 ? 'Пополнение' : 'Списание', title);
  return true;
}

async function notifyBalance(env, user, delta, title, source = title) {
  if (!delta || !env.BOT_TOKEN) return;
  const icon = delta > 0 ? pe('in') : pe('out');
  const text = `<b>${icon}${title}\n\n${emoji('5931409969613116639', '🛡')}Сумма: ${Math.abs(delta).toLocaleString('ru-RU')} ₽</b>`;
  try {
    if (user.telegramChatId) await sendSafe(env, 'sendMessage', { chat_id: user.telegramChatId, parse_mode: 'HTML', text });
    if (env.ADMIN_ID && String(env.ADMIN_ID) !== String(user.telegramChatId)) {
      await notifyAdmin(env, `${text}\n${pe('globe')} Откуда: ${esc(source)}\n${pe('user')} ${tgName(user.telegramUsername)} (<code>${esc(user.username)}</code>)`);
    }
  } catch (e) { console.error('notifyBalance:', e.message); }
}

async function hmacHex(secret, data) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ── Ежедневное начисление ──
async function accrueDailyIncome(env) {
  const msk = new Date(Date.now() + 3 * 3600 * 1000);
  const dayStr = msk.toISOString().slice(0, 10);
  const dateStr = dayStr.split('-').reverse().join('.');
  const lockKey = `daily_income_lock:${dayStr}`;
  const doneKey = `daily_income_done:${dayStr}`;
  if (await env.WITHDRAWALS.get(doneKey)) return;
  const existingLock = await env.WITHDRAWALS.get(lockKey);
  if (existingLock && Date.now() - (Number(existingLock) || 0) < 30 * 60 * 1000) return;
  await env.WITHDRAWALS.put(lockKey, String(Date.now()), { expirationTtl: 3600 });

  let cursor;
  do {
    const list = await env.WITHDRAWALS.list({ prefix: 'user:', cursor });
    cursor = list.list_complete ? undefined : list.cursor;
    for (const key of list.keys) {
      try {
        const raw = await env.WITHDRAWALS.get(key.name);
        if (!raw) continue;
        const user = JSON.parse(raw);
        if (!user.username || !Array.isArray(user.servers) || !user.servers.length) continue;
        let dailyIncome = 0, rentedCount = 0;
        for (const sv of user.servers) if (sv.status === 'rented') { dailyIncome += Number(sv.dailyIncome) || 0; rentedCount++; }
        if (dailyIncome <= 0) continue;
        const userDayKey = `daily_income_user:${user.username.toLowerCase()}:${dayStr}`;
        if (await env.WITHDRAWALS.get(userDayKey)) continue;
        await env.WITHDRAWALS.put(userDayKey, '1', { expirationTtl: 60 * 60 * 24 * 3 });
        user.balance = Math.round(((Number(user.balance) || 0) + dailyIncome) * 100) / 100;
        user.transactions = user.transactions || [];
        user.transactions.push({ title: 'Доход от сервера', amount: dailyIncome, positive: true, ts: Date.now(), date: dateStr });
        if (user.transactions.length > 200) user.transactions = user.transactions.slice(-200);
        await env.WITHDRAWALS.put(key.name, JSON.stringify(user));
        if (user.telegramChatId) {
          await sendSafe(env, 'sendMessage', { chat_id: user.telegramChatId, parse_mode: 'HTML', text:
            `${pe('money')} <b>Ежедневное начисление:</b>\n${pe('date')} <b>Дата:</b> ${dateStr}\n${pe('server')} <b>Серверов:</b> ${rentedCount}\n${pe('income')} <b>Доход:</b> +${dailyIncome.toLocaleString('ru-RU')} ₽\n\n${pe('gift')} <b>Ваш баланс:</b> ${user.balance.toLocaleString('ru-RU')} ₽` });
        }
      } catch (e) { console.error('daily income user error:', key.name, e.message); }
    }
  } while (cursor);
  await env.WITHDRAWALS.put(doneKey, '1', { expirationTtl: 60 * 60 * 24 * 3 });
  await env.WITHDRAWALS.delete(lockKey);
  await invalidateUsersCache(env);
}

// ═══════════════════════════════════════════════════════════
// TELEGRAM-БОТ
// ═══════════════════════════════════════════════════════════
const SITE_URL = 'https://server-invest.ru';
const SUPPORT_URL = 'https://t.me/serverinvestsupp_bot';

async function tg(env, method, params) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) });
  const data = await res.json();
  if (!data.ok) console.error(method, data.description);
  return data;
}
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const emoji = (id, ch) => id ? `<tg-emoji emoji-id="${id}">${ch}</tg-emoji>` : ch;
async function sendSafe(env, method, params) {
  let res = await tg(env, method, params);
  if (res.ok) return res;
  const plain = JSON.parse(JSON.stringify(params, (k, v) => (k === 'icon_custom_emoji_id' || k === 'style') ? undefined : v));
  for (const f of ['text', 'caption']) if (plain[f]) plain[f] = plain[f].replace(/<\/?tg-emoji[^>]*>/g, '');
  return tg(env, method, plain);
}
async function webhookSecret(env) { return (await hmacHex(env.BOT_TOKEN, 'webhook')).slice(0, 48); }

async function ensureAccount(env, from, chatId) {
  const linkRaw = await env.WITHDRAWALS.get(`tg_user:${chatId}`);
  if (linkRaw) {
    let linkedUsername = '';
    try { linkedUsername = JSON.parse(linkRaw).username; } catch (e) {}
    const raw = linkedUsername ? await env.WITHDRAWALS.get(`user:${linkedUsername.toLowerCase()}`) : null;
    if (raw) {
      const user = JSON.parse(raw);
      let changed = false;
      if (user.telegramUsername !== (from.username || '')) {
        const old = user.telegramUsername;
        user.telegramUsername = from.username || '';
        changed = true;
        if (old) await env.WITHDRAWALS.delete(`tg_username:${old.toLowerCase()}`);
        if (user.telegramUsername) await env.WITHDRAWALS.put(`tg_username:${user.telegramUsername.toLowerCase()}`, user.username);
      }
      if (user.telegramFirstName !== (from.first_name || '')) { user.telegramFirstName = from.first_name || ''; changed = true; }
      if (user.telegramChatId !== chatId) { user.telegramChatId = chatId; changed = true; }
      if (!user.refCode) {
        let code = generateRefCode(user.username); let tries = 0;
        while (await env.WITHDRAWALS.get(`refcode:${code}`) && tries < 10) { code = generateRefCode(user.username); tries++; }
        user.refCode = code; changed = true;
        await env.WITHDRAWALS.put(`refcode:${code}`, user.username);
      } else {
        const existingRef = await env.WITHDRAWALS.get(`refcode:${user.refCode}`);
        if (!existingRef) await env.WITHDRAWALS.put(`refcode:${user.refCode}`, user.username);
      }
      await ensureWalletAddress(env, user, `user:${user.username.toLowerCase()}`);
      if (changed) await env.WITHDRAWALS.put(`user:${user.username.toLowerCase()}`, JSON.stringify(user));
      return { user, isNew: false };
    }
    await env.WITHDRAWALS.delete(`tg_user:${chatId}`);
  }
  const rawBase = from.username || `user_${chatId}`;
  const base = String(rawBase).replace(/[^a-zA-Z0-9_]/g, '').slice(0, 28) || `user_${chatId}`;
  let login;
  do { login = `${base}${Math.floor(1000 + Math.random() * 9000)}`; } while (await env.WITHDRAWALS.get(`user:${login.toLowerCase()}`));
  const password = [...crypto.getRandomValues(new Uint8Array(8))].map(b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
  let refCode = generateRefCode(login); let tries = 0;
  while (await env.WITHDRAWALS.get(`refcode:${refCode}`) && tries < 10) { refCode = generateRefCode(login); tries++; }
  const user = {
    id: Date.now(), username: login, password, balance: 0, transactions: [], servers: [],
    telegramChatId: chatId, telegramUsername: from.username || '', telegramFirstName: from.first_name || '',
    createdAt: Date.now(), refCode, referralCount: 0,
    verified: false, verifiedAt: null, badge: '', displayName: '',
  };
  await ensureWalletAddress(env, user, `user:${login.toLowerCase()}`);
  await env.WITHDRAWALS.put(`user:${login.toLowerCase()}`, JSON.stringify(user));
  await env.WITHDRAWALS.put(`tg_user:${chatId}`, JSON.stringify({ username: login }));
  await env.WITHDRAWALS.put(`refcode:${refCode}`, login);
  if (user.telegramUsername) await env.WITHDRAWALS.put(`tg_username:${user.telegramUsername.toLowerCase()}`, login);
  await invalidateUsersCache(env);
  return { user, isNew: true };
}

async function handleStart(env, msg) {
  const chatId = String(msg.chat.id);
  const { user, isNew } = await ensureAccount(env, msg.from, chatId);
  const payload = (msg.text || '').split(' ')[1] || '';
  if (payload.startsWith('ref_') && !user.referredBy) {
    const refCode = payload.slice(4).toUpperCase();
    const ownerUsername = await env.WITHDRAWALS.get(`refcode:${refCode}`);
    if (ownerUsername && ownerUsername.toLowerCase() !== user.username.toLowerCase()) {
      user.referredBy = refCode; user.referredByUsername = ownerUsername; user.referredAt = Date.now();
      await env.WITHDRAWALS.put(`user:${user.username.toLowerCase()}`, JSON.stringify(user));
      await creditUser(env, ownerUsername, REFERRAL_BONUS, 'Реферальный бонус', true);
      const ownerRaw0 = await env.WITHDRAWALS.get(`user:${ownerUsername.toLowerCase()}`);
      if (ownerRaw0) { const owner0 = JSON.parse(ownerRaw0); owner0.referralCount = (Number(owner0.referralCount) || 0) + 1; await env.WITHDRAWALS.put(`user:${ownerUsername.toLowerCase()}`, JSON.stringify(owner0)); }
      await invalidateUsersCache(env);
      const totalRefs = await countReferrals(env, refCode);
      const ownerRaw = await env.WITHDRAWALS.get(`user:${ownerUsername.toLowerCase()}`);
      if (ownerRaw) {
        const owner = JSON.parse(ownerRaw);
        if (owner.telegramChatId) {
          const refName = user.telegramUsername ? '@' + user.telegramUsername : (user.telegramFirstName || user.username);
          const res = await sendSafe(env, 'sendMessage', { chat_id: owner.telegramChatId, parse_mode: 'HTML', text: `${emoji('5890944389773005080', '💬')}<b>Пополнение: +${REFERRAL_BONUS}₽</b>\n\n${emoji('5877530150345641603', '👤')}<b>У вас новый реферал ${esc(refName)}</b>\n${emoji('5879770735999717115', '👤')}<b>Количество ваших рефералов: ${totalRefs}</b>` });
          if (!res.ok) console.error('Referral notify failed:', owner.telegramChatId, res.description);
        } else {
          await notifyAdmin(env, `⚠️ Реферал ${esc(user.username)} привязан к ${esc(ownerUsername)}, но у реферера нет telegramChatId — уведомление не отправлено.`);
        }
      }
    }
  }
  await sendSafe(env, 'sendMessage', {
    chat_id: chatId, parse_mode: 'HTML',
    text: `${emoji('5312326644764018054', '✅')} <b>${isNew ? 'Аккаунт создан и привязан к Telegram.' : 'Ваш аккаунт привязан к Telegram.'}</b>\n\n` +
      `${emoji('5879770735999717115', '👤')} <b>login:</b> <code>${esc(user.username)}</code>\n` +
      `${emoji('6005570495603282482', '🔑')} <b>password:</b> <code>${esc(user.password)}</code>\n\n` +
      `${emoji('5879895758202735862', '🔒')} <b>Сохраните эти данные.</b>\n` +
      `${emoji('5879585266426973039', '🌐')} <b>Они понадобятся для входа в веб-версию.</b>\n\n` +
      `${emoji('5944970130554359187', '💳')} <b>Ваш адрес кошелька:</b>\n<code>${esc(user.walletAddress)}</code>`,
  });
  const welcome = {
    chat_id: chatId, parse_mode: 'HTML',
    caption: `${emoji('5197288647275071607', '🛡')} <b>Welcome to Server Invest</b>\n\n${emoji('5341463415137263205', '👁')} <b>Платформа аренды вычислительных мощностей с ежедневным доходом.</b>`,
    reply_markup: { inline_keyboard: [
      [{ text: 'Open the App', web_app: { url: SITE_URL }, icon_custom_emoji_id: '5983399041197675256', style: 'primary' }],
      [{ text: 'Support', url: SUPPORT_URL, icon_custom_emoji_id: '5985774024968379294', style: 'primary' }],
    ] },
  };
  const photo = await sendSafe(env, 'sendPhoto', { ...welcome, photo: `${SITE_URL}/logo.jpg` });
  if (!photo.ok) await sendSafe(env, 'sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: welcome.caption, reply_markup: welcome.reply_markup });
  if (isNew && env.ADMIN_ID) {
    await notifyAdmin(env, `${pe('user')} <b>Новый пользователь!</b>\n\n${pe('key')} Логин: <code>${esc(user.username)}</code>\n${pe('globe')} TG: ${tgName(msg.from.username)}\n${pe('sum')} ID в системе: <code>${user.id}</code>\n💳 Адрес: <code>${esc(user.walletAddress)}</code>`);
  }
}

// ── Рассылка ──
const cancelRow = [{ text: '❌ Отмена', callback_data: 'bc_cancel' }];
function parseButtons(text) {
  const rows = [];
  for (const line of text.split('\n').map(l => l.trim()).filter(Boolean)) {
    const row = [];
    for (const part of line.split('|')) {
      const p = part.trim();
      let m = p.match(/^(.+?)\s+[-–—]\s+((?:https?|tg):\/\/\S+)$/);
      if (m) { row.push({ text: m[1], url: m[2], style: 'primary' }); continue; }
      m = p.match(/^(.+?)\s*::\s*(\d{10,20})\s*::\s*((?:https?|tg):\/\/\S+)$/);
      if (m) { row.push({ text: m[1], url: m[3], icon_custom_emoji_id: m[2], style: 'primary' }); continue; }
      return null;
    }
    rows.push(row);
  }
  return rows.length ? { inline_keyboard: rows } : null;
}
function buildContent(msg) {
  const raw = msg.text ?? msg.caption ?? '';
  const entities = msg.entities || msg.caption_entities || [];
  if (/<\/?(b|i|u|s|a|code|pre|blockquote|tg-spoiler)[\s>]/i.test(raw) && !entities.some(e => e.type !== 'url')) {
    if (msg.text) return { method: 'sendMessage', params: { text: raw, parse_mode: 'HTML' } };
    if (msg.photo) return { method: 'sendPhoto', params: { photo: msg.photo.at(-1).file_id, caption: raw, parse_mode: 'HTML' } };
    if (msg.video) return { method: 'sendVideo', params: { video: msg.video.file_id, caption: raw, parse_mode: 'HTML' } };
  }
  return { method: 'copyMessage', params: { from_chat_id: msg.chat.id, message_id: msg.message_id } };
}
async function showPreview(env, chatId, state) {
  const res = await tg(env, state.method, { chat_id: chatId, ...state.params, reply_markup: state.markup });
  if (!res.ok) { await env.WITHDRAWALS.delete('bc_state'); return tg(env, 'sendMessage', { chat_id: chatId, text: `${pe('no')} Telegram не принял сообщение: ${res.description}\nНачните заново: /admin` }); }
  state.step = 'confirm';
  await env.WITHDRAWALS.put('bc_state', JSON.stringify(state), { expirationTtl: 3600 });
  await tg(env, 'sendMessage', { chat_id: chatId, text: `${pe('info')} Выше превью. Отправить всем?`, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✅ Отправить', callback_data: 'bc_send' }], cancelRow] } });
}
async function queueBroadcast(env, job) {
  const existing = await env.WITHDRAWALS.get('bc_queue');
  if (existing) {
    const q = JSON.parse(existing);
    if (Date.now() - (q.updatedAt || 0) < 10 * 60 * 1000 && q.pos < q.ids.length) return null;
    await env.WITHDRAWALS.delete('bc_queue');
  }
  const ids = []; let cursor;
  do {
    const list = await env.WITHDRAWALS.list({ prefix: 'tg_user:', cursor });
    for (const k of list.keys) {
      const chatId = k.name.slice('tg_user:'.length);
      const linkRaw = await env.WITHDRAWALS.get(k.name);
      if (!linkRaw) continue;
      try { const { username } = JSON.parse(linkRaw); if (await env.WITHDRAWALS.get(`user:${username.toLowerCase()}`)) ids.push(chatId); } catch (e) {}
    }
    cursor = list.list_complete ? null : list.cursor;
  } while (cursor);
  await env.WITHDRAWALS.put('bc_queue', JSON.stringify({ ...job, ids, pos: 0, sent: 0, failed: 0, updatedAt: Date.now() }));
  return ids.length;
}
async function processQueue(env, opts = {}) {
  const raw = await env.WITHDRAWALS.get('bc_queue');
  if (!raw) return { sent: 0, failed: 0 };
  const q = JSON.parse(raw);
  if (q.pauseUntil && Date.now() < q.pauseUntil) return q;
  const start = Date.now();
  const maxMs = opts.maxMs || 20000;
  const batch = Math.min(Number(env.BROADCAST_BATCH) || 30, 30);
  let processed = 0;

  while (q.pos < q.ids.length && processed < batch && Date.now() - start < maxMs) {
    const chatId = q.ids[q.pos];
    const res = await tg(env, q.method, { chat_id: chatId, ...q.params, ...(q.markup ? { reply_markup: q.markup } : {}) });
    if (res.error_code === 429) {
      const retry = Number(res.parameters?.retry_after) || 1;
      q.pauseUntil = Date.now() + Math.min(retry, 60) * 1000;
      q.updatedAt = Date.now();
      await env.WITHDRAWALS.put('bc_queue', JSON.stringify(q));
      return q;
    }
    if (res.ok) q.sent++;
    else q.failed++;
    q.pos++; processed++;
    await new Promise(r => setTimeout(r, 25));
  }

  q.updatedAt = Date.now();
  delete q.pauseUntil;
  if (q.pos >= q.ids.length) {
    await env.WITHDRAWALS.delete('bc_queue');
    if (env.ADMIN_ID) await tg(env, 'sendMessage', { chat_id: env.ADMIN_ID, parse_mode: 'HTML', text: `${pe('ok')} Рассылка завершена.\nОтправлено: ${q.sent}\nОшибок: ${q.failed}` });
  } else {
    await env.WITHDRAWALS.put('bc_queue', JSON.stringify(q));
  }
  return q;
}

async function handleUpdate(env, update) {
  const cb = update.callback_query;
  const msg = update.message;
  const from = cb?.from || msg?.from;
  const chat = cb?.message?.chat || msg?.chat;
  if (!from || !chat || chat.type !== 'private') return;
  const chatId = String(chat.id);
  const isAdmin = String(from.id) === String(env.ADMIN_ID);
  const say = (text, keyboard) => tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: keyboard && { inline_keyboard: keyboard } });
  const stateRaw = isAdmin ? await env.WITHDRAWALS.get('bc_state') : null;
  const state = stateRaw ? JSON.parse(stateRaw) : null;

  if (cb) {
    await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
    if (!isAdmin) return;
    if (!cb.data) return;
    if (cb.data.startsWith('sr_')) {
      const [action, id] = cb.data.split(':');
      const res = await processServerRequest(env, id, action === 'sr_ok');
      if (!res.ok) return say(esc(res.error));
      await tg(env, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
      return say(action === 'sr_ok' ? `${pe('ok')} Заявка одобрена` : `${pe('no')} Заявка отклонена`);
    }
    if (cb.data.startsWith('wd_')) {
      const [action, id] = cb.data.split(':');
      const approve = action === 'wd_ok';
      const raw = await env.WITHDRAWALS.get(`withdraw:${id}`);
      if (!raw) return say(esc('Заявка не найдена'));
      const w = JSON.parse(raw);
      if (w.status !== 'pending') return say(esc('Заявка уже обработана'));
      const userKey = `user:${w.username.toLowerCase()}`;
      const userRaw = await env.WITHDRAWALS.get(userKey);
      if (!userRaw) return say(esc('Пользователь не найден'));
      const user = JSON.parse(userRaw);
      const dateStr = new Date().toLocaleString('ru-RU');
      if (approve) {
        w.status = 'approved'; w.processedAt = Date.now();
        user.transactions = user.transactions || [];
        user.transactions.push({ title: `Вывод одобрен (${w.network || 'USDT'})`, amount: Number(w.amount), positive: false, ts: Date.now(), date: dateStr });
        await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
        if (user.telegramChatId) await sendSafe(env, 'sendMessage', { chat_id: user.telegramChatId, parse_mode: 'HTML', text: `${pe('ok')} <b>Заявка на вывод одобрена.</b>\n\n${pe('sum')} Сумма: <b>${Number(w.amount).toLocaleString('ru-RU')} ₽</b>` });
      } else {
        w.status = 'rejected'; w.processedAt = Date.now();
        user.balance = r2((Number(user.balance) || 0) + Number(w.amount));
        user.transactions = user.transactions || [];
        user.transactions.push({ title: `Возврат вывода (отклонено)`, amount: Number(w.amount), positive: true, ts: Date.now(), date: dateStr });
        await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
        if (user.telegramChatId) await sendSafe(env, 'sendMessage', { chat_id: user.telegramChatId, parse_mode: 'HTML', text: `${pe('no')} <b>Заявка на вывод отклонена.</b>\nСумма <b>${Number(w.amount).toLocaleString('ru-RU')} ₽</b> возвращена на баланс.` });
      }
      await env.WITHDRAWALS.put(`withdraw:${id}`, JSON.stringify(w));
      await invalidateUsersCache(env);
      await tg(env, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
      return say(approve ? `${pe('ok')} Вывод одобрен` : `${pe('no')} Вывод отклонён, средства возвращены`);
    }
    if (cb.data.startsWith('vr_')) {
      const [action, id] = cb.data.split(':');
      const approve = action === 'vr_ok';
      const username = await env.WITHDRAWALS.get(`verify_request_id:${id}`);
      if (!username) return say(esc('Заявка не найдена'));
      const key = `verify_request:${username.toLowerCase()}`;
      const raw = await env.WITHDRAWALS.get(key);
      if (!raw) return say(esc('Заявка не найдена'));
      const req = JSON.parse(raw);
      if (req.status !== 'pending') return say(esc('Заявка уже обработана'));
      req.status = approve ? 'approved' : 'rejected';
      req.processedAt = Date.now();
      await env.WITHDRAWALS.put(key, JSON.stringify(req), { expirationTtl: 60 * 60 * 24 * 30 });
      const userKey = `user:${username.toLowerCase()}`;
      const userRaw = await env.WITHDRAWALS.get(userKey);
      if (userRaw) {
        const user = JSON.parse(userRaw);
        user.verified = approve;
        user.verifiedAt = approve ? Date.now() : null;
        await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
        await invalidateUsersCache(env);
        if (user.telegramChatId) {
          if (approve) {
            await sendSafe(env, 'sendMessage', { chat_id: user.telegramChatId, parse_mode: 'HTML', text: `${pe('ok')}<b>Вы верифицированный пользователь.</b>\n\n${emoji('5361993818373655559', '🔁')}<b>Теперь вам доступны переводы - вывод ваших средств.</b>\n\n${emoji('5467615907519929866', '✈️')}<b>Так же вам доступна смена вашего имени пользователю.</b>` });
          } else {
            await sendSafe(env, 'sendMessage', { chat_id: user.telegramChatId, parse_mode: 'HTML', text: `${pe('no')} <b>Заявка на верификацию отклонена.</b>\nНапишите в поддержку для уточнения деталей.` });
          }
        }
      }
      await tg(env, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
      return say(approve ? `${pe('ok')} Верификация одобрена` : `${pe('no')} Верификация отклонена`);
    }
    if (cb.data === 'bc_new') {
      await env.WITHDRAWALS.put('bc_state', JSON.stringify({ step: 'content' }), { expirationTtl: 3600 });
      return say('Пришлите пост одним сообщением: текст, фото, видео или GIF с подписью.\nФорматирование делайте средствами Telegram.', [cancelRow]);
    }
    if (cb.data === 'bc_cancel') { await env.WITHDRAWALS.delete('bc_state'); return say(`${pe('no')} Рассылка отменена.`); }
    if (cb.data === 'bc_nobtn' || cb.data === 'bc_send') {
      if (!state) return say(`${pe('info')} Сессия истекла. Начните заново: /admin`);
      if (cb.data === 'bc_nobtn' && state.step === 'buttons') return showPreview(env, chatId, state);
      if (cb.data === 'bc_send' && state.step === 'confirm') {
        await env.WITHDRAWALS.delete('bc_state');
        const total = await queueBroadcast(env, { method: state.method, params: state.params, markup: state.markup });
        if (total === null) return say(`${pe('info')} Предыдущая рассылка ещё идёт. Дождитесь её окончания.`);
        await say(`${pe('rocket')} Начинаю рассылку. Получателей: ${total}`);
        return processQueue(env, { maxMs: 25000 });
      }
      return;
    }
    return;
  }

  const command = (msg.text || '').split(/[\s@]/)[0];
  if (command === '/start') return handleStart(env, msg);
  if (command === '/id') return say(`${pe('key')} <b>Ваш ID:</b> <code>${from.id}</code>`);
  if (command === '/cancel') {
    if (!isAdmin) return;
    await env.WITHDRAWALS.delete('bc_state');
    return say(`${pe('no')} Отменено.`);
  }
  if (command === '/admin') {
    if (!isAdmin) return say(`${pe('deny')} <b>У вас нет доступа.</b>`);
    return say(`${pe('key')} <b>Админ-панель</b>`, [[{ text: 'Создать рассылку', callback_data: 'bc_new', icon_custom_emoji_id: '5983399041197675256', style: 'primary' }]]);
  }
  if (command === '/gifts') {
    const linkRaw = await env.WITHDRAWALS.get(`tg_user:${chatId}`);
    if (!linkRaw) return say(`${pe('no')} <b>Аккаунт не привязан.</b> Напишите /start`);
    const username = JSON.parse(linkRaw).username;
    const userRaw = await env.WITHDRAWALS.get(`user:${username.toLowerCase()}`);
    if (!userRaw) return say(`${pe('no')} <b>Аккаунт не найден.</b> Напишите /start`);
    const user = JSON.parse(userRaw);
    let refCode = user.refCode;
    if (!refCode) {
      refCode = generateRefCode(user.username); let tries = 0;
      while (await env.WITHDRAWALS.get(`refcode:${refCode}`) && tries < 10) { refCode = generateRefCode(user.username); tries++; }
      user.refCode = refCode;
      await env.WITHDRAWALS.put(`user:${user.username.toLowerCase()}`, JSON.stringify(user));
    }
    const existingRef = await env.WITHDRAWALS.get(`refcode:${refCode}`);
    if (!existingRef) await env.WITHDRAWALS.put(`refcode:${refCode}`, user.username);
    const refs = Number(user.referralCount) || 0;
    const refLink = `https://t.me/serverinvestapp?start=ref_${refCode}`;
    return sendSafe(env, 'sendMessage', {
      chat_id: chatId, parse_mode: 'HTML',
      text: `${emoji('5976406997648548203', '🎁')}<b>GIFTS FROM SERVER INVEST </b>\n\n${emoji('5944970130554359187', '👥')}<b>Referral: ${refs}</b>\n\n${emoji('5879585266426973039', '🔗')}<b>Ваша реферальная ссылка:</b>\n<code>${esc(refLink)}</code>`,
      reply_markup: { inline_keyboard: [[{ text: '📋 Скопировать ссылку', copy_text: { text: refLink }, style: 'primary' }]] }
    });
  }
  if (!state || command.startsWith('/')) return;
  if (state.step === 'content') {
    if (msg.media_group_id) return say(`${pe('info')} Альбомы не поддерживаются. Пришлите одно фото или видео.`, [cancelRow]);
    await env.WITHDRAWALS.put('bc_state', JSON.stringify({ step: 'buttons', ...buildContent(msg) }), { expirationTtl: 3600 });
    return say('Теперь кнопки, по одной строке на ряд:\n\n<code>Открыть сайт - https://server-invest.ru\nКанал :: 5983399041197675256 :: https://t.me/channel | Помощь - https://t.me/serverinvestsupp_bot</code>\n\n• Знак <code>|</code> ставит кнопки в один ряд\n• После <code>::</code> укажите premium-emoji id (из @idstickerbot)\n• Цвет кнопок — синий (primary) по умолчанию', [[{ text: 'Без кнопок', callback_data: 'bc_nobtn' }], cancelRow]);
  }
  if (state.step === 'buttons') {
    const markup = parseButtons(msg.text || '');
    if (!markup) return say(`${pe('no')} Не понял формат. Пример: <code>Сайт - https://server-invest.ru</code>\nили <code>Сайт :: 5983399041197675256 :: https://server-invest.ru</code>`, [cancelRow]);
    return showPreview(env, chatId, { ...state, markup });
  }
}

// ── Уведомления админу ──
const PE = {
  user: ['5879770735999717115', '👤'], ok: ['5312326644764018054', '✅'], money: ['5811989245761426317', '💰'],
  server: ['5931415565955503486', '🖥'], in: ['5877307202888273539', '📥'], sum: ['5931409969613116639', '🛡'],
  key: ['6005570495603282482', '🔑'], date: ['5987929428536075624', '📅'], globe: ['5879585266426973039', '🌐'],
  users: ['5879770735999717115', '👥'],
  income: ['5987880246865565644', '📈'], gift: ['5985472565508838112', '🎁'], rocket: ['5201691993775818138', '🚀'],
  link: ['5879585266426973039', '🔗'], card: ['5944970130554359187', '💳'], lock: ['5879895758202735862', '🔒'],
  no: ['', '❌'], out: ['', '📤'], deny: ['', '⛔'], info: ['', 'ℹ️'],
};
const pe = k => emoji(...PE[k]);
const tgName = name => name && !/^user_\d+$/.test(name) ? '@' + esc(String(name).replace(/^@/, '')) : 'без username';

async function notifyAdmin(env, text, keyboard) {
  if (!env.ADMIN_ID || !env.BOT_TOKEN) return;
  try { await sendSafe(env, 'sendMessage', { chat_id: env.ADMIN_ID, parse_mode: 'HTML', text, ...(keyboard && { reply_markup: { inline_keyboard: keyboard } }) }); } catch (e) { console.error('notifyAdmin:', e.message); }
}

async function processServerRequest(env, id, approve) {
  const key = `serverrequest:${id}`;
  const raw = await env.WITHDRAWALS.get(key);
  if (!raw) return { error: 'Заявка не найдена' };
  const r = JSON.parse(raw);
  if (r.status !== 'pending') return { error: 'Заявка уже обработана' };
  const userKey = `user:${r.clientUsername.toLowerCase()}`;
  const userRaw = await env.WITHDRAWALS.get(userKey);
  if (!userRaw) return { error: 'Пользователь не найден' };
  const user = JSON.parse(userRaw);
  if (approve) {
    const model = SERVER_CATALOG[r.modelId];
    if (!model) return { error: 'Модель не найдена в каталоге' };
    if ((Number(user.balance) || 0) < r.price) return { error: `Недостаточно средств: баланс ${user.balance || 0} ₽, цена ${r.price} ₽` };
    user.balance = Math.round((user.balance - r.price) * 100) / 100;
    user.servers = [...(user.servers || []), { id: `srv_${crypto.randomUUID()}`, modelId: model.id, name: model.name, specs: model.specs, price: r.price, dailyIncome: model.dailyIncome, status: 'rented', statusText: 'Арендован', createdAt: Date.now() }];
    user.transactions = [...(user.transactions || []), { title: `Покупка сервера ${model.name}`, amount: r.price, positive: false, ts: Date.now(), date: new Date().toLocaleString('ru-RU') }];
    if (user.transactions.length > 200) user.transactions = user.transactions.slice(-200);
    await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
    await invalidateUsersCache(env);
  }
  r.status = approve ? 'approved' : 'rejected';
  await env.WITHDRAWALS.put(key, JSON.stringify(r), { expirationTtl: 60 * 60 * 24 * 30 });
  if (user.telegramChatId) await sendSafe(env, 'sendMessage', { chat_id: user.telegramChatId, parse_mode: 'HTML', text: approve ? `${pe('ok')} <b>Заявка одобрена.</b> Сервер ${esc(r.modelName)} выдан, списано ${r.price} ₽.` : `${pe('no')} <b>Заявка на сервер ${esc(r.modelName)} отклонена.</b>` });
  return { ok: true };
}

async function listByPrefix(env, prefix) {
  const items = []; let cursor;
  do {
    const list = await env.WITHDRAWALS.list({ prefix, cursor });
    for (const k of list.keys) { const raw = await env.WITHDRAWALS.get(k.name); if (raw) { try { items.push(JSON.parse(raw)); } catch (e) {} } }
    cursor = list.list_complete ? undefined : list.cursor;
  } while (cursor);
  return items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

async function verifyInitData(env, initData) {
  try {
    if (!env.BOT_TOKEN) return { ok: false, error: 'server_config', message: 'BOT_TOKEN не задан в Worker' };
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return { ok: false, error: 'no_hash', message: 'Откройте приложение через кнопку в боте' };
    const authDateRaw = params.get('auth_date');
    if (!authDateRaw) return { ok: false, error: 'no_auth_date', message: 'Нет auth_date в initData' };
    params.delete('hash');
    const check = [...params].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const enc = new TextEncoder();
    const sign = async (keyBytes, dataStr) => crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), enc.encode(dataStr));
    const secret = await sign(enc.encode('WebAppData'), String(env.BOT_TOKEN).trim());
    const hex = [...new Uint8Array(await sign(secret, check))].map(b => b.toString(16).padStart(2, '0')).join('');
    if (hex !== hash) {
      console.warn('verifyInitData: signature mismatch', { got: hex.slice(0, 16), expected: hash.slice(0, 16), botTokenPrefix: (env.BOT_TOKEN || '').slice(0, 10) + '…', initDataLen: initData.length });
      return { ok: false, error: 'bad_signature', message: 'Проверьте BOT_TOKEN в Worker (должен быть токен бота @serverinvestapp)' };
    }
    const authDate = Number(authDateRaw);
    if (!authDate || Date.now() / 1000 - authDate > 86400) return { ok: false, error: 'expired', message: 'Данные Telegram устарели. Перезапустите приложение.' };
    return { ok: true };
  } catch (e) {
    console.error('verifyInitData error:', e.stack || e.message);
    return { ok: false, error: 'verify_error', message: 'Ошибка проверки: ' + e.message };
  }
}

async function getSessionUser(env, request) {
  const token = getToken(request);
  if (!token) return null;
  const s = await env.WITHDRAWALS.get(`session:${token}`);
  if (!s) return null;
  let session; try { session = JSON.parse(s); } catch (e) { return null; }
  if (Number(session.expiresAt) < Date.now()) return null;
  const u = await env.WITHDRAWALS.get(`user:${session.username.toLowerCase()}`);
  return u ? JSON.parse(u) : null;
}