// ═══════════════════════════════════════════════════════════
// CLOUDFLARE WORKER — ServerInvest API (Final Full Version)
// ═══════════════════════════════════════════════════════════

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, DELETE',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

// Обновленный каталог (без Lite, с Colossus и Leviathan)
const SERVER_CATALOG = {
  standart: { id: 'standart', name: 'Standart', specs: '4 vCore / 8 GB / 100 GB', price: 3500, dailyIncome: 93, monthlyIncome: 2790, paybackDays: 38 },
  business: { id: 'business', name: 'Business', specs: '8 vCore / 16 GB / 200 GB', price: 7500, dailyIncome: 193, monthlyIncome: 5790, paybackDays: 39 },
  ultra: { id: 'ultra', name: 'Ultra', specs: '24 vCore / 64 GB / 1 TB', price: 28000, dailyIncome: 620, monthlyIncome: 18600, paybackDays: 45 },
  titan: { id: 'titan', name: 'Titan', specs: '48 vCore / 128 GB / 2 TB', price: 56000, dailyIncome: 1180, monthlyIncome: 35400, paybackDays: 47 },
  colossus: { id: 'colossus', name: 'Colossus', specs: '96 vCore / 256 GB / 4 TB', price: 112000, dailyIncome: 2300, monthlyIncome: 69000, paybackDays: 49 },
  leviathan: { id: 'leviathan', name: 'Leviathan', specs: '192 vCore / 512 GB / 8 TB', price: 224000, dailyIncome: 4480, monthlyIncome: 134400, paybackDays: 50 },
};

const REFERRAL_BONUS = 150;
const USDT_RATE = 83;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

    try {
      // ═══════════════════════════════════════════════════════════
      // 1. АВТОРИЗАЦИЯ И ПРОФИЛЬ
      // ═══════════════════════════════════════════════════════════
      
      if (path === '/api/auth/login' && request.method === 'POST') {
        const { username, password } = await request.json();
        if (!username || !password) return json({ error: 'Missing fields' }, 400);
        
        const userKey = `user:${username.toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(userKey);
        if (!raw) return json({ error: 'Неверный логин или пароль' }, 401);
        
        const user = JSON.parse(raw);
        if (user.password !== password) return json({ error: 'Неверный логин или пароль' }, 401);
        
        const token = generateToken();
        await env.WITHDRAWALS.put(`session:${token}`, JSON.stringify({
          token, userId: user.id, username: user.username, 
          createdAt: Date.now(), expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000
        }), { expirationTtl: 60 * 60 * 24 * 7 });
        
        return json({ ok: true, token, user: sanitizeUser(user) });
      }

      if (path === '/api/auth/me' && request.method === 'GET') {
        const token = getToken(request);
        if (!token) return json({ error: 'No token' }, 401);
        
        const sessionRaw = await env.WITHDRAWALS.get(`session:${token}`);
        if (!sessionRaw) return json({ error: 'Invalid session' }, 401);
        
        const session = JSON.parse(sessionRaw);
        if (session.expiresAt < Date.now()) {
          await env.WITHDRAWALS.delete(`session:${token}`);
          return json({ error: 'Session expired' }, 401);
        }
        
        const userRaw = await env.WITHDRAWALS.get(`user:${session.username.toLowerCase()}`);
        if (!userRaw) return json({ error: 'User not found' }, 404);
        
        return json({ ok: true, user: sanitizeUser(JSON.parse(userRaw)) });
      }

      if (path === '/api/telegram/webapp-auth' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const initData = body.initData || '';
        if (!initData) return json({ ok: false, error: 'No initData' }, 400);
        
        const params = new URLSearchParams(initData);
        const userStr = params.get('user');
        if (!userStr) return json({ ok: false, error: 'no_user' }, 401);
        
        let tgUser; try { tgUser = JSON.parse(userStr); } catch (e) { return json({ ok: false, error: 'invalid_user_json' }, 401); }
        if (!tgUser || !tgUser.id) return json({ ok: false, error: 'No chat_id' }, 401);
        
        const chatId = String(tgUser.id);
        const linkRaw = await env.WITHDRAWALS.get(`tg_user:${chatId}`);
        if (linkRaw) {
          const linkedUsername = JSON.parse(linkRaw).username;
          const userKey = `user:${linkedUsername.toLowerCase()}`;
          const userRaw = await env.WITHDRAWALS.get(userKey);
          if (userRaw) {
            const user = JSON.parse(userRaw);
            const token = generateToken();
            await env.WITHDRAWALS.put(`session:${token}`, JSON.stringify({
              token, userId: user.id, username: user.username, 
              createdAt: Date.now(), expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000
            }), { expirationTtl: 60 * 60 * 24 * 7 });
            return json({ ok: true, token, user: sanitizeUser(user) });
          }
        }
        return json({ ok: false, error: 'no_account', message: 'Аккаунт не привязан. Напишите /start' }, 404);
      }

      if (path === '/api/user/change-password' && request.method === 'POST') {
        const token = getToken(request);
        if (!token) return json({ error: 'No token' }, 401);
        const sessionRaw = await env.WITHDRAWALS.get(`session:${token}`);
        if (!sessionRaw) return json({ error: 'Invalid session' }, 401);
        
        const session = JSON.parse(sessionRaw); 
        const { oldPassword, newPassword } = await request.json();
        if (newPassword.length < 6) return json({ error: 'Пароль минимум 6 символов' }, 400);
        
        const userKey = `user:${session.username.toLowerCase()}`; 
        const raw = await env.WITHDRAWALS.get(userKey);
        if (!raw) return json({ error: 'User not found' }, 404);
        
        const user = JSON.parse(raw); 
        if (user.password !== oldPassword) return json({ error: 'Неверный текущий пароль' }, 401);
        
        user.password = newPassword; 
        await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
        return json({ ok: true });
      }

      // ═══════════════════════════════════════════════════════════
      // 2. РЕФЕРАЛЬНАЯ СИСТЕМА
      // ═══════════════════════════════════════════════════════════

      if (path === '/api/user/referrals' && request.method === 'GET') {
        const token = getToken(request);
        if (!token) return json({ error: 'No token' }, 401);
        const sessionRaw = await env.WITHDRAWALS.get(`session:${token}`);
        if (!sessionRaw) return json({ error: 'Invalid session' }, 401);
        
        const session = JSON.parse(sessionRaw); 
        const userKey = `user:${session.username.toLowerCase()}`;
        const raw = await env.WITHDRAWALS.get(userKey);
        if (!raw) return json({ error: 'User not found' }, 404);
        
        const user = JSON.parse(raw);
        let refCode = user.refCode;
        if (!refCode) { 
          refCode = generateRefCode(user.username); 
          user.refCode = refCode; 
          await env.WITHDRAWALS.put(userKey, JSON.stringify(user)); 
        }
        
        const list = await env.WITHDRAWALS.list({ prefix: 'user:' });
        const referrals = [];
        for (const k of list.keys) { 
          const uRaw = await env.WITHDRAWALS.get(k.name); 
          if (uRaw) { 
            const u = JSON.parse(uRaw); 
            if (u.referredBy === refCode) referrals.push({ username: u.username, joinedAt: u.createdAt }); 
          } 
        }
        
        const totalEarned = referrals.length * REFERRAL_BONUS;
        return json({ ok: true, refCode, link: `https://t.me/ServerInvestapp?start=ref_${refCode}`, referrals, totalReferrals: referrals.length, totalEarned });
      }

      // ═══════════════════════════════════════════════════════════
      // 3. СЕРВЕРЫ И ЗАЯВКИ
      // ═══════════════════════════════════════════════════════════
      
      if (path === '/api/servers/catalog' && request.method === 'GET') {
        return json({ ok: true, catalog: Object.values(SERVER_CATALOG) });
      }

      if (path === '/api/servers/my' && request.method === 'GET') {
        const token = getToken(request);
        if (!token) return json({ error: 'No token' }, 401);
        const sessionRaw = await env.WITHDRAWALS.get(`session:${token}`);
        if (!sessionRaw) return json({ error: 'Invalid session' }, 401);
        
        const session = JSON.parse(sessionRaw);
        const userRaw = await env.WITHDRAWALS.get(`user:${session.username.toLowerCase()}`);
        if (!userRaw) return json({ error: 'User not found' }, 404);
        
        const user = JSON.parse(userRaw);
        return json({ ok: true, servers: user.servers || [] });
      }

      if (path === '/api/servers/request' && request.method === 'POST') {
        const token = getToken(request);
        if (!token) return json({ error: 'No token' }, 401);
        const sessionRaw = await env.WITHDRAWALS.get(`session:${token}`);
        if (!sessionRaw) return json({ error: 'Invalid session' }, 401);
        
        const session = JSON.parse(sessionRaw); 
        const { modelId, username, comment } = await request.json();
        const model = SERVER_CATALOG[modelId]; 
        if (!model) return json({ error: 'Модель не найдена' }, 400);
        
        const requestId = `sr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await env.WITHDRAWALS.put(`serverrequest:${requestId}`, JSON.stringify({
          id: requestId, modelId: model.id, modelName: model.name, specs: model.specs, price: model.price,
          username, userId: session.userId, clientUsername: session.username,
          comment: comment || '', status: 'pending', createdAt: Date.now(),
        }), { expirationTtl: 60 * 60 * 24 * 30 });
        
        return json({ ok: true, requestId });
      }

      // ═══════════════════════════════════════════════════════════
      // 4. ВЫВОД СРЕДСТВ
      // ═══════════════════════════════════════════════════════════

      if (path === '/api/withdraw' && request.method === 'POST') {
        const body = await request.json();
        const { username, userId, amount, date } = body;
        if (!username || !amount || !userId) return json({ error: 'Missing fields' }, 400);
        
        const withdrawalId = `w_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await env.WITHDRAWALS.put(`withdraw:${withdrawalId}`, JSON.stringify({
          id: withdrawalId, username, userId, amount: Number(amount), date,
          status: 'pending', createdAt: Date.now(),
        }), { expirationTtl: 60 * 60 * 24 * 30 });
        
        return json({ ok: true, withdrawalId });
      }

      if (path === '/api/withdraw/list' && request.method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId) return json({ error: 'Missing userId' }, 400);
        
        const list = await env.WITHDRAWALS.list({ prefix: 'withdraw:' });
        const result = [];
        for (const key of list.keys) { 
          const raw = await env.WITHDRAWALS.get(key.name); 
          if (raw) { 
            const item = JSON.parse(raw); 
            if (String(item.userId) === String(userId)) result.push(item); 
          } 
        }
        result.sort((a, b) => b.createdAt - a.createdAt);
        return json({ ok: true, items: result });
      }

      // ═══════════════════════════════════════════════════════════
      // 5. ПЛАТЕЖИ
      // ═══════════════════════════════════════════════════════════
      
      if (path === '/api/payments/cispay/create' && request.method === 'POST') {
        const token = getToken(request);
        if (!token) return json({ error: 'Unauthorized' }, 401);
        const sessionRaw = await env.WITHDRAWALS.get(`session:${token}`);
        if (!sessionRaw) return json({ error: 'Invalid session' }, 401);
        
        const session = JSON.parse(sessionRaw);
        const body = await request.json().catch(() => ({}));
        const amountRub = Number(body.amount);
        const method = String(body.method || 'SBP').toUpperCase();
        
        if (!amountRub || amountRub < 100) return json({ error: 'Минимум 100 ₽' }, 400);
        
        const userRaw = await env.WITHDRAWALS.get(`user:${session.username.toLowerCase()}`);
        if (!userRaw) return json({ error: 'User not found' }, 404);
        const user = JSON.parse(userRaw);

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

        await env.WITHDRAWALS.put(`cispay_invoice:${cisData.id}`, JSON.stringify({
          id: cisData.id, username: user.username, amountRub, status: 'PENDING'
        }), { expirationTtl: 60 * 60 * 24 * 3 });
        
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
          const invRaw = await env.WITHDRAWALS.get(`cispay_invoice:${invoiceId}`);
          if (invRaw) {
            const inv = JSON.parse(invRaw);
            if (inv.status !== 'PAID') {
              await creditUser(env, inv.username, inv.amountRub, 'Пополнение СБП/Карта');
              inv.status = 'PAID';
              await env.WITHDRAWALS.put(`cispay_invoice:${invoiceId}`, JSON.stringify(inv));
            }
          }
        }
        return json({ ok: true });
      }

      if (path === '/api/payments/crypto/create' && request.method === 'POST') {
        const token = getToken(request);
        if (!token) return json({ error: 'Unauthorized' }, 401);
        const sessionRaw = await env.WITHDRAWALS.get(`session:${token}`);
        if (!sessionRaw) return json({ error: 'Invalid session' }, 401);
        
        const session = JSON.parse(sessionRaw);
        const body = await request.json().catch(() => ({}));
        const amountRub = Number(body.amount);
        
        if (!amountRub || amountRub < 500) return json({ error: 'Минимум 500 ₽' }, 400);
        
        const userRaw = await env.WITHDRAWALS.get(`user:${session.username.toLowerCase()}`);
        if (!userRaw) return json({ error: 'User not found' }, 404);
        const user = JSON.parse(userRaw);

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

        await env.WITHDRAWALS.put(`crypto_invoice:${cryptoData.result.invoice_id}`, JSON.stringify({
          invoiceId: cryptoData.result.invoice_id, username: user.username, amountRub, status: 'pending'
        }), { expirationTtl: 60 * 60 * 24 * 3 });
        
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
          const invRaw = await env.WITHDRAWALS.get(`crypto_invoice:${invoiceId}`);
          if (invRaw) {
            const inv = JSON.parse(invRaw);
            if (inv.status !== 'paid') {
              await creditUser(env, inv.username, inv.amountRub, 'Пополнение Crypto USDT');
              inv.status = 'paid';
              await env.WITHDRAWALS.put(`crypto_invoice:${invoiceId}`, JSON.stringify(inv));
            }
          }
        }
        return json({ ok: true });
      }

      // ═══════════════════════════════════════════════════════════
      // 6. ПРОМОКОДЫ И ТОП
      // ═══════════════════════════════════════════════════════════
      
      if (path === '/api/promo/activate' && request.method === 'POST') {
        const token = getToken(request);
        if (!token) return json({ error: 'Unauthorized' }, 401);
        const sessionRaw = await env.WITHDRAWALS.get(`session:${token}`);
        if (!sessionRaw) return json({ error: 'Invalid session' }, 401);
        
        const session = JSON.parse(sessionRaw);
        const body = await request.json().catch(() => ({}));
        let code = String(body.code || '').trim().toUpperCase();
        
        const promoIdRaw = await env.WITHDRAWALS.get(`promo_by_code:${code}`);
        if (!promoIdRaw) return json({ error: 'Промокод не найден' }, 404);
        
        const promoRaw = await env.WITHDRAWALS.get(`promo:${promoIdRaw}`);
        if (!promoRaw) return json({ error: 'Промокод не найден' }, 404);
        
        const promo = JSON.parse(promoRaw);
        if (!promo.active) return json({ error: 'Промокод не активен' }, 400);
        
        const userKey = `user:${session.username.toLowerCase()}`;
        const userRaw = await env.WITHDRAWALS.get(userKey);
        if (!userRaw) return json({ error: 'User not found' }, 404);
        
        const user = JSON.parse(userRaw);
        const amount = Number(promo.amount) || 0;
        
        user.balance = Math.round(((Number(user.balance) || 0) + amount) * 100) / 100;
        await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
        
        promo.usedCount = (promo.usedCount || 0) + 1;
        await env.WITHDRAWALS.put(`promo:${promoIdRaw}`, JSON.stringify(promo));
        
        return json({ ok: true, amount, balance: user.balance });
      }

      if (path === '/api/top' && request.method === 'GET') {
        const raw = await env.WITHDRAWALS.get('site_top_list');
        const list = raw ? JSON.parse(raw) : [];
        return json({ ok: true, users: list });
      }

      // ═══════════════════════════════════════════════════════════
      // 7. АДМИНКА
      // ═══════════════════════════════════════════════════════════
      
      if (path === '/api/admin/login' && request.method === 'POST') {
        const { login, password } = await request.json();
        if (login === env.ADMIN_LOGIN && password === env.ADMIN_PASSWORD) {
          return json({ ok: true, token: 'adm_' + Date.now() });
        }
        return json({ error: 'Неверный логин или пароль' }, 401);
      }

      if (path === '/api/admin/users' && request.method === 'GET') {
        const list = await env.WITHDRAWALS.list({ prefix: 'user:' });
        const users = [];
        for (const key of list.keys) {
          const raw = await env.WITHDRAWALS.get(key.name);
          if (raw) users.push(sanitizeUser(JSON.parse(raw)));
        }
        users.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        return json({ ok: true, users });
      }

      if (path === '/api/admin/user' && request.method === 'POST') {
        const { username, password, balance, id } = await request.json();
        const userKey = `user:${username.toLowerCase()}`;
        const existing = await env.WITHDRAWALS.get(userKey);
        
        if (existing) {
          const user = JSON.parse(existing);
          if (password) user.password = password;
          if (balance !== undefined) user.balance = Number(balance);
          await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
          return json({ ok: true, user: sanitizeUser(user) });
        } else {
          const newUser = { id: id || Date.now(), username, password, balance: Number(balance) || 0, transactions: [], servers: [], createdAt: Date.now() };
          await env.WITHDRAWALS.put(userKey, JSON.stringify(newUser));
          return json({ ok: true, user: sanitizeUser(newUser) });
        }
      }

      if (path === '/api/admin/user' && request.method === 'DELETE') {
        const username = url.searchParams.get('username');
        await env.WITHDRAWALS.delete(`user:${username.toLowerCase()}`);
        return json({ ok: true });
      }

      if (path === '/api/admin/top/add' && request.method === 'POST') {
        const { name, serversCount, referralsCount, totalEarned } = await request.json();
        const raw = await env.WITHDRAWALS.get('site_top_list');
        let list = raw ? JSON.parse(raw) : [];
        
        const existingIdx = list.findIndex(u => u.name.toLowerCase() === name.toLowerCase());
        const newUser = { id: 'top_' + Date.now(), name, serversCount: Number(serversCount) || 0, referralsCount: Number(referralsCount) || 0, totalEarned: Number(totalEarned) || 0 };
        
        if (existingIdx !== -1) list[existingIdx] = { ...list[existingIdx], ...newUser };
        else list.push(newUser);
        
        list.sort((a, b) => b.totalEarned - a.totalEarned);
        await env.WITHDRAWALS.put('site_top_list', JSON.stringify(list));
        return json({ ok: true });
      }

      if (path === '/api/admin/top/delete' && request.method === 'POST') {
        const { name } = await request.json();
        const raw = await env.WITHDRAWALS.get('site_top_list');
        let list = raw ? JSON.parse(raw) : [];
        list = list.filter(u => u.name.toLowerCase() !== name.toLowerCase());
        await env.WITHDRAWALS.put('site_top_list', JSON.stringify(list));
        return json({ ok: true });
      }

      if (path === '/api/admin/promo/create' && request.method === 'POST') {
        const { code, amount, maxUses } = await request.json();
        const promoId = 'p_' + Date.now();
        const promo = { id: promoId, code: code.toUpperCase(), amount: Number(amount), maxUses: Number(maxUses) || 0, usedCount: 0, active: true, createdAt: Date.now() };
        await env.WITHDRAWALS.put(`promo:${promoId}`, JSON.stringify(promo));
        await env.WITHDRAWALS.put(`promo_by_code:${code.toUpperCase()}`, promoId);
        return json({ ok: true, promo });
      }

      // Одобрение/Отклонение выводов
      if (path === '/api/admin/withdrawals' && request.method === 'GET') {
        const list = await env.WITHDRAWALS.list({ prefix: 'withdraw:' }); 
        const result = [];
        for (const key of list.keys) { 
          const raw = await env.WITHDRAWALS.get(key.name); 
          if (raw) result.push(JSON.parse(raw)); 
        }
        result.sort((a, b) => b.createdAt - a.createdAt); 
        return json({ ok: true, items: result });
      }

      if (path === '/api/admin/withdrawals/process' && request.method === 'POST') {
        const { withdrawalId, action } = await request.json();
        if (!withdrawalId || !['approve', 'reject'].includes(action)) return json({ error: 'Invalid params' }, 400);
        
        const raw = await env.WITHDRAWALS.get(`withdraw:${withdrawalId}`);
        if (!raw) return json({ error: 'Not found' }, 404);
        
        const w = JSON.parse(raw);
        if (w.status !== 'pending') return json({ error: 'Already processed' }, 400);
        
        w.status = action === 'approve' ? 'approved' : 'rejected';
        await env.WITHDRAWALS.put(`withdraw:${withdrawalId}`, JSON.stringify(w));
        
        if (action === 'approve') {
          const userKey = `user:${w.username.toLowerCase()}`;
          const userRaw = await env.WITHDRAWALS.get(userKey);
          if (userRaw) {
            const user = JSON.parse(userRaw);
            user.balance = Math.max(0, (user.balance || 0) - w.amount);
            await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
          }
        }
        
        return json({ ok: true });
      }

      return json({ error: 'Not found', path }, 404);
    } catch (err) {
      console.error('Handler error:', err.message);
      return json({ error: err.message || 'Server error' }, 500);
    }
  },

  // ═══════════════════════════════════════════════════════════
  // CRON: Ежедневное начисление (00:05 МСК)
  // ═══════════════════════════════════════════════════════════
  async scheduled(event, env, ctx) {
    ctx.waitUntil(accrueDailyIncome(env));
  }
};

// ═══════════════════════════════════════════════════════════
// ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ
// ═══════════════════════════════════════════════════════════
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { 
    status, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } 
  });
}

function getToken(request) {
  const auth = request.headers.get('Authorization');
  if (!auth) return null;
  return auth.replace('Bearer ', '').trim();
}

function generateToken() {
  return 'tkn_' + Date.now() + '_' + Math.random().toString(36).slice(2, 12);
}

function sanitizeUser(user) {
  if (!user) return user;
  const copy = { ...user };
  delete copy.password;
  return copy;
}

function generateRefCode(username) {
  return username.slice(0, 4).toUpperCase() + Math.floor(1000 + Math.random() * 9000);
}

async function creditUser(env, username, amount, title) {
  const userKey = `user:${username.toLowerCase()}`;
  const userRaw = await env.WITHDRAWALS.get(userKey);
  if (!userRaw) return false;
  
  const user = JSON.parse(userRaw);
  user.balance = Math.round(((Number(user.balance) || 0) + Number(amount)) * 100) / 100;
  user.transactions = user.transactions || [];
  user.transactions.push({ title, amount: Math.abs(Number(amount)), positive: Number(amount) > 0, date: new Date().toLocaleString('ru-RU') });
  
  await env.WITHDRAWALS.put(userKey, JSON.stringify(user));
  return true;
}

async function hmacHex(secret, data) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function accrueDailyIncome(env) {
  console.log("Запуск ежедневного начисления...");
  
  const list = await env.WITHDRAWALS.list({ prefix: 'user:' });
  const now = new Date();
  const dateStr = now.toLocaleDateString('ru-RU'); 

  // ID премиум-эмодзи
  const E_MONEY = "5811989245761426317";
  const E_DATE = "5987929428536075624";
  const E_SERVER = "5931415565955503486";
  const E_INCOME = "5987880246865565644";
  const E_GIFT = "5985472565508838112";

  for (const key of list.keys) {
    const raw = await env.WITHDRAWALS.get(key.name);
    if (!raw) continue;
    
    const user = JSON.parse(raw);
    
    if (!user.telegramChatId) continue;
    if (!user.servers || user.servers.length === 0) continue;
    
    let dailyIncome = 0;
    let rentedCount = 0;
    
    user.servers.forEach(s => {
      if (s.status === 'rented') {
        dailyIncome += Number(s.dailyIncome) || 0;
        rentedCount++;
      }
    });

    if (dailyIncome > 0) {
      user.balance = Math.round(((Number(user.balance) || 0) + dailyIncome) * 100) / 100;
      user.transactions = user.transactions || [];
      user.transactions.push({ title: 'Ежедневное начисление', amount: dailyIncome, positive: true, date: dateStr });
      
      await env.WITHDRAWALS.put(key.name, JSON.stringify(user));

      const message = 
        `<tg-emoji emoji-id="${E_MONEY}">💰</tg-emoji><b>Ежедневное начисление:</b>\n` +
        `<tg-emoji emoji-id="${E_DATE}">📅</tg-emoji><b>Дата:</b> ${dateStr}\n` +
        `<tg-emoji emoji-id="${E_SERVER}">🤖</tg-emoji><b>Серверов:</b> ${rentedCount}\n` +
        `<tg-emoji emoji-id="${E_INCOME}">📈</tg-emoji><b>Доход:</b> +${dailyIncome.toLocaleString('ru-RU')} ₽\n\n` +
        `<tg-emoji emoji-id="${E_GIFT}">🎁</tg-emoji><b>Ваш баланс:</b> ${user.balance.toLocaleString('ru-RU')} ₽`;

      await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: user.telegramChatId, text: message, parse_mode: 'HTML' })
      });
    }
  }
  console.log("Начисление завершено.");
}