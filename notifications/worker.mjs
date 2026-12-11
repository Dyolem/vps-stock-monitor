const site = "https://dyolem.github.io/vps-stock-monitor/";
const siteOrigin = new URL(site).origin;
const stockPing = "https://stockping.meowvps.com/v1/events";
const pushPlus = "https://www.pushplus.plus/send";
const maxEventAge = 10 * 60_000;
const merchantIdPattern = /^[a-z0-9_-]{1,64}$/;
const tokenPattern = /^[A-Za-z0-9_-]{20,128}$/;
const pairingPattern = /^[A-Za-z0-9_-]{32}$/;
const day = 24 * 60 * 60_000;

let initialized;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class DeliveryError extends Error {
  constructor(code) {
    super("PushPlus delivery failed");
    this.code = code;
  }
}

function initialize(db) {
  initialized ??= db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS stock_alert (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      receiver_token TEXT NOT NULL DEFAULT '',
      merchants TEXT NOT NULL DEFAULT '{}',
      cursor INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0,
      lease_until INTEGER NOT NULL DEFAULT 0,
      last_checked_at INTEGER NOT NULL DEFAULT 0,
      last_sent_at INTEGER NOT NULL DEFAULT 0,
      last_test_at INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,
      problem TEXT NOT NULL DEFAULT ''
    )`),
    db.prepare("INSERT OR IGNORE INTO stock_alert (id) VALUES (1)"),
  ]).catch(error => {
    initialized = undefined;
    throw error;
  });
  return initialized;
}

function configured(env) {
  return Boolean(env.DB && /^[a-f0-9]{64}$/.test(env.NOTIFY_PAIRING_HASH ?? ""));
}

async function authorized(request, env) {
  const code = request.headers.get("Authorization")?.match(/^Bearer ([A-Za-z0-9_-]{32})$/)?.[1];
  if (!code || !pairingPattern.test(code)) return false;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code)));
  const hash = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  let mismatch = 0;
  for (let i = 0; i < hash.length; i++) mismatch |= hash.charCodeAt(i) ^ env.NOTIFY_PAIRING_HASH.charCodeAt(i);
  return mismatch === 0;
}

function json(data, status, origin) {
  const headers = new Headers({ "Cache-Control": "no-store", Vary: "Origin" });
  if (origin === siteOrigin) headers.set("Access-Control-Allow-Origin", origin);
  return Response.json(data, { status, headers });
}

function preflight() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": siteOrigin,
      "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "600",
      Vary: "Origin",
    },
  });
}

async function readJson(request) {
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) {
    throw new RequestError(415, "请提交 JSON 格式的设置。");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, "设置内容为空。");
  const decoder = new TextDecoder();
  let length = 0;
  let body = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 8_192) {
      await reader.cancel();
      throw new RequestError(413, "设置内容过长。");
    }
    body += decoder.decode(value, { stream: true });
  }
  try {
    return JSON.parse(body + decoder.decode());
  } catch {
    throw new RequestError(400, "设置内容格式有误。");
  }
}

function currentSettings(db) {
  return db.prepare("SELECT * FROM stock_alert WHERE id = 1").first();
}

function settingsForBrowser(record) {
  return {
    bound: Boolean(record.receiver_token),
    merchantIds: Object.keys(JSON.parse(record.merchants)),
    lastCheckedAt: record.last_checked_at || null,
    lastSentAt: record.last_sent_at || null,
    problem: record.problem,
  };
}

async function fetchEvents(params) {
  const url = new URL(stockPing);
  url.search = new URLSearchParams(params);
  const response = await fetch(url, { signal: AbortSignal.timeout(9_000), redirect: "error" });
  if (!response.ok) throw new Error("StockPing request failed");
  const data = await response.json();
  if (!Array.isArray(data.events) || !Number.isSafeInteger(data.next) || data.next < 0) {
    throw new Error("StockPing event response invalid");
  }
  return data;
}

async function saveSettings(db, body) {
  if (!Array.isArray(body?.merchantIds) || body.merchantIds.length > 64 ||
    !body.merchantIds.every(id => typeof id === "string" && merchantIdPattern.test(id))) {
    throw new RequestError(400, "请选择有效的商家。");
  }
  const ids = [...new Set(body.merchantIds)];
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (token && !tokenPattern.test(token)) throw new RequestError(400, "请输入有效的推送加 Token。");

  const previous = await currentSettings(db);
  const receiver = token || previous.receiver_token;
  if (ids.length && !receiver) throw new RequestError(400, "请先填写推送加 Token。");

  const previousMerchants = JSON.parse(previous.merchants);
  const newReceiver = receiver !== previous.receiver_token;
  const needsBaseline = ids.some(id => newReceiver || !Object.hasOwn(previousMerchants, id));
  const baseline = needsBaseline ? (await fetchEvents({ limit: 1 })).next : previous.cursor;
  const merchants = Object.fromEntries(ids.map(id => [
    id,
    !newReceiver && Object.hasOwn(previousMerchants, id) ? previousMerchants[id] : baseline,
  ]));
  const cursor = newReceiver || !Object.keys(previousMerchants).length ? baseline : previous.cursor;
  const result = await db.prepare(`UPDATE stock_alert
    SET receiver_token = ?, merchants = ?, cursor = MAX(cursor, ?), revision = revision + 1,
        lease_until = 0, retry_at = 0, problem = ''
    WHERE id = 1 AND revision = ?`).bind(receiver, JSON.stringify(merchants), cursor, previous.revision).run();
  if (!result.meta.changes) throw new RequestError(409, "设置刚在另一处更新，请刷新后重试。");
  return settingsForBrowser(await currentSettings(db));
}

function formatProblem(error) {
  if (error.code === 905) return "推送加需要完成实名认证。";
  if (error.code === 900) return "推送加微信额度已用完或发送已停用。";
  if (Number.isInteger(error.code)) return `推送加拒绝发送（${error.code}），请检查 Token 和微信通道。`;
  return "推送加暂时不可用，稍后会重试。";
}

async function sendMessage(token, title, content) {
  const response = await fetch(pushPlus, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, title, content, template: "html", channel: "wechat" }),
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  }).catch(() => { throw new DeliveryError(); });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.code !== 200) {
    throw new DeliveryError(typeof payload?.code === "number" ? payload.code : undefined);
  }
}

function clean(value, max) {
  return Array.from(String(value ?? "").trim()).slice(0, max).join("");
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function productUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && url.href.length < 1_000) return url.href;
  } catch {
    // The message can still link to the dashboard.
  }
  return site;
}

export function chooseRestocks(events, merchants, cursor, now) {
  const currentProductEvents = new Map();
  for (const event of events) {
    if (!Number.isSafeInteger(event?.seq) || event.seq <= cursor || typeof event.id !== "string") continue;
    const merchant = event.merchant ?? event.product?.merchant;
    if (!Object.hasOwn(merchants, merchant) || event.seq <= merchants[merchant]) continue;
    if (!["restock", "soldout"].includes(event.type)) continue;
    const previous = currentProductEvents.get(event.id);
    if (!previous || event.seq > previous.seq) currentProductEvents.set(event.id, event);
  }
  return [...currentProductEvents.values()].filter(event => {
    const observedAt = Date.parse(event.ts);
    if (event.type !== "restock" || !Number.isFinite(observedAt) || now - observedAt > maxEventAge) return false;
    const product = event.product;
    return product?.status !== "sold_out" || !(Date.parse(product.last_checked) >= observedAt);
  }).sort((a, b) => b.seq - a.seq);
}

function restockMessage(alerts) {
  const vendor = event => clean(event.product?.merchant_name ?? event.merchant, 32);
  const name = event => clean(event.product?.name ?? event.id, 150);
  const shops = new Set(alerts.map(vendor));
  const title = alerts.length === 1
    ? clean(`${vendor(alerts[0])} 补货 · ${name(alerts[0])}`, 90)
    : `${shops.size} 家商家补货 · ${alerts.length} 个套餐`;
  const rows = alerts.slice(0, 8).map(event => {
    const product = event.product;
    const price = clean(product?.price?.text, 60);
    const description = [vendor(event), name(event), price].filter(Boolean).join(" · ");
    return `<li><a href="${escapeHtml(productUrl(product?.url))}">${escapeHtml(description)}</a></li>`;
  });
  const more = alerts.length > rows.length ? `<p>另有 ${alerts.length - rows.length} 个套餐</p>` : "";
  return { title, content: `<ul>${rows.join("")}</ul>${more}<p><a href="${site}">查看 VPS 库存</a></p>` };
}

async function sendTest(db) {
  const previous = await currentSettings(db);
  if (!previous.receiver_token) throw new RequestError(409, "请先保存推送加 Token。");
  const now = Date.now();
  const lease = await db.prepare(`UPDATE stock_alert SET last_test_at = ?
    WHERE id = 1 AND revision = ? AND last_test_at < ?`).bind(now, previous.revision, now - 60_000).run();
  if (!lease.meta.changes) throw new RequestError(429, "测试通知每分钟可发送一次。");

  try {
    await sendMessage(previous.receiver_token, "VPS 库存监控测试", `<p>手机通知已连通。</p><p><a href="${site}">打开库存看板</a></p>`);
  } catch (error) {
    if (!(error instanceof DeliveryError)) throw error;
    throw new RequestError(502, formatProblem(error));
  }
  return { accepted: true };
}

export async function checkStock(env) {
  if (!configured(env)) return;
  const db = env.DB;
  await initialize(db);
  const current = await currentSettings(db);
  const merchants = JSON.parse(current.merchants);
  const now = Date.now();
  if (!current.receiver_token || !Object.keys(merchants).length || current.retry_at > now) return;

  const lease = await db.prepare(`UPDATE stock_alert SET lease_until = ?
    WHERE id = 1 AND revision = ? AND cursor = ? AND lease_until < ? AND retry_at <= ?`)
    .bind(now + 45_000, current.revision, current.cursor, now, now).run();
  if (!lease.meta.changes) return;

  try {
    const data = await fetchEvents({ since: current.cursor, limit: 100 });
    const alerts = chooseRestocks(data.events, merchants, current.cursor, Date.now());
    if (alerts.length) {
      const message = restockMessage(alerts);
      await sendMessage(current.receiver_token, message.title, message.content);
    }
    await db.prepare(`UPDATE stock_alert SET cursor = ?, last_checked_at = ?, last_sent_at = ?,
      lease_until = 0, retry_at = 0, problem = '' WHERE id = 1 AND revision = ?`)
      .bind(Math.max(current.cursor, data.next), Date.now(), alerts.length ? Date.now() : current.last_sent_at, current.revision).run();
  } catch (error) {
    const delivery = error instanceof DeliveryError;
    const problem = delivery ? formatProblem(error) : "库存事件暂时无法同步，下一轮会重试。";
    let retryAt = 0;
    if (delivery) {
      // Retry temporary failures without spending the provider quota every minute.
      retryAt = Date.now() + 120_000;
      if (error.code === 900) retryAt = Math.ceil((Date.now() + 8 * 3_600_000) / day) * day - 8 * 3_600_000;
      if (error.code === 905) retryAt = Date.now() + 30 * 60_000;
    }
    await db.prepare(`UPDATE stock_alert SET lease_until = 0, problem = ?, retry_at = ?
      WHERE id = 1 AND revision = ?`).bind(problem, retryAt, current.revision).run();
  }
}

async function handleRequest(request, env) {
  const path = new URL(request.url).pathname;
  const origin = request.headers.get("Origin");
  if (origin && origin !== siteOrigin) return json({ error: "不支持此来源。" }, 403);
  if (request.method === "OPTIONS" && origin === siteOrigin) return preflight();

  if (path === "/health" && request.method === "GET") {
    return json({ ready: configured(env), channel: "wechat" }, 200, origin);
  }
  if (!configured(env)) return json({ error: "通知服务尚未配置。" }, 503, origin);
  if (!(await authorized(request, env))) return json({ error: "配对码有误。" }, 401, origin);

  try {
    await initialize(env.DB);
    if (path === "/api/settings" && request.method === "GET") {
      return json(settingsForBrowser(await currentSettings(env.DB)), 200, origin);
    }
    if (path === "/api/settings" && request.method === "PUT") {
      return json(await saveSettings(env.DB, await readJson(request)), 200, origin);
    }
    if (path === "/api/settings" && request.method === "DELETE") {
      await env.DB.prepare(`UPDATE stock_alert SET
        receiver_token = '', merchants = '{}', revision = revision + 1, lease_until = 0,
        last_checked_at = 0, last_sent_at = 0, last_test_at = 0, retry_at = 0, problem = ''
        WHERE id = 1`).run();
      return json(settingsForBrowser(await currentSettings(env.DB)), 200, origin);
    }
    if (path === "/api/test" && request.method === "POST") {
      return json(await sendTest(env.DB), 202, origin);
    }
    return json({ error: "请求地址有误。" }, 404, origin);
  } catch (error) {
    if (error instanceof RequestError) return json({ error: error.message }, error.status, origin);
    return json({ error: "通知服务暂时不可用，请稍后重试。" }, 503, origin);
  }
}

export default {
  fetch: handleRequest,
  async scheduled(_event, env) {
    await checkStock(env);
  },
};
