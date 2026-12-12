const site = "https://dyolem.github.io/vps-stock-monitor/";
const siteOrigin = new URL(site).origin;
const stockPing = "https://stockping.meowvps.com/v1/events";
const wechatApi = "https://api.weixin.qq.com";
const fieldNames = { merchant: "merchant", product: "product", price: "price", time: "time" };
const maxEventAge = 10 * 60_000;
const day = 24 * 60 * 60_000;
const merchantIdPattern = /^[a-z0-9_-]{1,64}$/;
const pairingPattern = /^[A-Za-z0-9_-]{32}$/;
const encoder = new TextEncoder();
const clock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "short",
});

let initialized;
let encryptionKey;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class DeliveryError extends Error {
  constructor(code) {
    super("WeChat delivery failed");
    this.code = code;
  }
}

function initialize(db) {
  initialized ??= initializeTables(db).catch(error => {
    initialized = undefined;
    throw error;
  });
  return initialized;
}

async function initializeTables(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS wechat_alert (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    account TEXT NOT NULL DEFAULT '{}',
    secret_box TEXT NOT NULL DEFAULT '',
    access_box TEXT NOT NULL DEFAULT '',
    access_until INTEGER NOT NULL DEFAULT 0,
    merchants TEXT NOT NULL DEFAULT '{}',
    cursor INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER NOT NULL DEFAULT 0,
    last_checked_at INTEGER NOT NULL DEFAULT 0,
    last_sent_at INTEGER NOT NULL DEFAULT 0,
    last_test_at INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    problem TEXT NOT NULL DEFAULT ''
  )`).run();

  const legacy = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stock_alert'").first();
  if (legacy) {
    await db.prepare(`INSERT OR IGNORE INTO wechat_alert (id, merchants, cursor)
      SELECT id, merchants, cursor FROM stock_alert WHERE id = 1`).run();
  }
  await db.prepare("INSERT OR IGNORE INTO wechat_alert (id) VALUES (1)").run();
}

function configured(env) {
  return Boolean(env.DB && /^[a-f0-9]{64}$/.test(env.NOTIFY_PAIRING_HASH ?? "")
    && /^[A-Za-z0-9_-]{43}$/.test(env.WECHAT_CREDENTIAL_KEY ?? ""));
}

function fromBase64Url(value) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
}

function toBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function keyFor(env) {
  encryptionKey ??= crypto.subtle.importKey("raw", fromBase64Url(env.WECHAT_CREDENTIAL_KEY), "AES-GCM", false, ["encrypt", "decrypt"]);
  return encryptionKey;
}

async function seal(env, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyFor(env), encoder.encode(value));
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(encrypted))}`;
}

async function unseal(env, value) {
  const [iv, ciphertext] = value.split(".");
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64Url(iv) }, await keyFor(env), fromBase64Url(ciphertext));
  return new TextDecoder().decode(decrypted);
}

async function authorized(request, env) {
  const code = request.headers.get("Authorization")?.match(/^Bearer ([A-Za-z0-9_-]{32})$/)?.[1];
  if (!code || !pairingPattern.test(code)) return false;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(code)));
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
  return db.prepare("SELECT * FROM wechat_alert WHERE id = 1").first();
}

function settingsForBrowser(record) {
  return {
    bound: Boolean(record.secret_box),
    provider: "wechat-official",
    account: JSON.parse(record.account),
    merchantIds: Object.keys(JSON.parse(record.merchants)),
    lastCheckedAt: record.last_checked_at || null,
    lastSentAt: record.last_sent_at || null,
    problem: record.problem,
  };
}

async function fetchEvents(params) {
  const url = new URL(stockPing);
  url.search = new URLSearchParams(params);
  const response = await fetch(url, { signal: AbortSignal.timeout(9_000), redirect: "manual" });
  if (!response.ok) throw new Error("StockPing request failed");
  const data = await response.json();
  if (!Array.isArray(data.events) || !Number.isSafeInteger(data.next) || data.next < 0) {
    throw new Error("StockPing event response invalid");
  }
  return data;
}

function textValue(value) {
  return typeof value === "string" ? value.trim() : "";
}

function readAccount(input) {
  if (!input || !["sandbox", "service"].includes(input.mode)) {
    throw new RequestError(400, "请选择微信账号类型。");
  }
  const appId = textValue(input.appId);
  const openId = textValue(input.openId);
  const templateId = textValue(input.templateId);
  if (!/^wx[a-zA-Z0-9]{16}$/.test(appId) || !/^[A-Za-z0-9_-]{16,128}$/.test(openId) ||
    !/^[A-Za-z0-9_-]{12,128}$/.test(templateId)) {
    throw new RequestError(400, "请核对 AppID、接收者 OpenID 和模板 ID。");
  }

  const fields = input.mode === "sandbox" ? fieldNames
    : Object.fromEntries(Object.keys(fieldNames)
      .map(role => [role, textValue(input.fields?.[role])])
      .filter(([, field]) => field));
  const names = Object.values(fields);
  if (!names.length || names.some(name => !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name))
    || new Set(names).size !== names.length) {
    throw new RequestError(400, "请填写模板中实际存在的字段名，每个字段只用一次。");
  }
  return { mode: input.mode, appId, openId, templateId, fields };
}

async function saveSettings(env, body) {
  if (!Array.isArray(body?.merchantIds) || body.merchantIds.length > 64 ||
    !body.merchantIds.every(id => typeof id === "string" && merchantIdPattern.test(id))) {
    throw new RequestError(400, "请选择有效的商家。");
  }
  if (!body.account) throw new RequestError(409, "请刷新看板，打开微信官方通知设置。");

  const db = env.DB;
  const previous = await currentSettings(db);
  const account = readAccount(body.account);
  const oldAccount = JSON.parse(previous.account);
  const secret = textValue(body.appSecret);
  if (secret && !/^[A-Za-z0-9]{32}$/.test(secret)) {
    throw new RequestError(400, "请核对微信公众平台的 AppSecret。");
  }
  if (!secret && (!previous.secret_box || oldAccount.appId !== account.appId)) {
    throw new RequestError(400, "首次绑定或切换 AppID 时，请填写对应的 AppSecret。");
  }

  const ids = [...new Set(body.merchantIds)];
  const previousMerchants = JSON.parse(previous.merchants);
  const resetAccess = Boolean(secret) || oldAccount.mode !== account.mode;
  const accountJson = JSON.stringify(account);
  const changedReceiver = Boolean(secret) || accountJson !== previous.account;
  const needsBaseline = ids.some(id => changedReceiver || !Object.hasOwn(previousMerchants, id));
  const baseline = needsBaseline ? (await fetchEvents({ limit: 1 })).next : previous.cursor;
  const merchants = Object.fromEntries(ids.map(id => [
    id,
    !changedReceiver && Object.hasOwn(previousMerchants, id) ? previousMerchants[id] : baseline,
  ]));
  const cursor = changedReceiver || !Object.keys(previousMerchants).length ? baseline : previous.cursor;
  const secretBox = secret ? await seal(env, secret) : previous.secret_box;

  const result = await db.prepare(`UPDATE wechat_alert
    SET account = ?, secret_box = ?, merchants = ?, cursor = MAX(cursor, ?),
        access_box = CASE WHEN ? THEN '' ELSE access_box END,
        access_until = CASE WHEN ? THEN 0 ELSE access_until END,
        revision = revision + 1, lease_until = 0, retry_at = 0, problem = ''
    WHERE id = 1 AND revision = ?`)
    .bind(accountJson, secretBox, JSON.stringify(merchants), cursor, resetAccess ? 1 : 0, resetAccess ? 1 : 0, previous.revision).run();
  if (!result.meta.changes) throw new RequestError(409, "设置刚在另一处更新，请刷新后重试。");
  return settingsForBrowser(await currentSettings(db));
}

function formatProblem(error) {
  if (error.code === 40164) return "微信拒绝了云端出口 IP（40164）。正式服务号需要将发送服务器的固定出口 IP 加入公众平台白名单。";
  if ([40001, 40013, 40125].includes(error.code)) return `微信凭据校验失败（${error.code}），请核对 AppID 和 AppSecret。`;
  if ([40003, 43004, 43101].includes(error.code)) return `微信拒绝向此接收者发送（${error.code}），请确认已关注该账号并填写对应 OpenID。`;
  if ([40037, 47003].includes(error.code)) return `微信模板校验失败（${error.code}），请核对模板 ID 和字段。`;
  if (error.code === 48001) return "微信未授予此账号模板消息权限（48001）。";
  if (Number.isInteger(error.code)) return `微信接口返回错误（${error.code}）。`;
  return "暂时无法连接微信官方接口，稍后会重试。";
}

async function callWechat(path, { query, body } = {}) {
  const url = new URL(path, wechatApi);
  if (query) url.search = new URLSearchParams(query);
  let response;
  try {
    response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8_000),
      redirect: "manual",
    });
  } catch {
    throw new DeliveryError();
  }

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || (payload.errcode !== undefined && payload.errcode !== 0)) {
    throw new DeliveryError(typeof payload?.errcode === "number" ? payload.errcode : undefined);
  }
  return payload;
}

async function accessToken(env, current, account, refresh = false) {
  if (!refresh && current.access_box && current.access_until > Date.now()) {
    return unseal(env, current.access_box);
  }

  const secret = await unseal(env, current.secret_box);
  const credentials = { grant_type: "client_credential", appid: account.appId, secret };
  const token = account.mode === "sandbox"
    ? await callWechat("/cgi-bin/token", { query: credentials })
    : await callWechat("/cgi-bin/stable_token", { body: credentials });
  if (typeof token.access_token !== "string" || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
    throw new DeliveryError();
  }
  const cacheUntil = Date.now() + Math.max(0, token.expires_in - 90) * 1_000;
  await env.DB.prepare("UPDATE wechat_alert SET access_box = ?, access_until = ? WHERE id = 1 AND revision = ?")
    .bind(await seal(env, token.access_token), cacheUntil, current.revision).run();
  return token.access_token;
}

function clean(value, max) {
  return Array.from(String(value ?? "").trim()).slice(0, max).join("");
}

function formatTime(value) {
  return clock.format(new Date(value));
}

function templateData(fields, values) {
  return Object.fromEntries(Object.entries(fields).map(([role, name]) => {
    const max = /^thing\d+$/.test(name) ? 20 : 120;
    return [name, { value: clean(values[role], max) || "见看板" }];
  }));
}

async function sendMessage(env, current, values) {
  const account = JSON.parse(current.account);
  const body = {
    touser: account.openId,
    template_id: account.templateId,
    url: site,
    data: templateData(account.fields, values),
  };
  const send = async (refresh) => {
    const token = await accessToken(env, current, account, refresh);
    const latest = await env.DB.prepare("SELECT revision FROM wechat_alert WHERE id = 1").first();
    if (latest.revision !== current.revision) throw new RequestError(409, "通知设置已更新，请用新设置重试。");
    const result = await callWechat("/cgi-bin/message/template/send", { query: { access_token: token }, body });
    if (result.errcode !== 0 || !result.msgid) throw new DeliveryError();
  };
  try {
    await send(false);
  } catch (error) {
    if (!(error instanceof DeliveryError) || ![40001, 40014, 42001].includes(error.code) ||
      !current.access_box || current.access_until <= Date.now()) throw error;
    await send(true);
  }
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
  const first = alerts[0];
  const vendor = event => clean(event.product?.merchant_name ?? event.merchant, 32);
  const shops = new Set(alerts.map(vendor));
  const plan = clean(first.product?.name ?? first.id, alerts.length > 1 ? 12 : 80);
  return {
    merchant: shops.size === 1 ? vendor(first) : `${shops.size} 家商家`,
    product: alerts.length === 1 ? plan : `${plan} 等 ${alerts.length} 个套餐`,
    price: alerts.length === 1 ? clean(first.product?.price?.text, 32) || "见看板" : "见看板",
    time: formatTime(first.ts),
  };
}

async function sendTest(env) {
  const db = env.DB;
  const previous = await currentSettings(db);
  if (!previous.secret_box) throw new RequestError(409, "请先保存微信账号和模板设置。");
  const now = Date.now();
  const lease = await db.prepare(`UPDATE wechat_alert SET last_test_at = ?, lease_until = ?
    WHERE id = 1 AND revision = ? AND last_test_at < ? AND lease_until < ?`)
    .bind(now, now + 50_000, previous.revision, now - 60_000, now).run();
  if (!lease.meta.changes) throw new RequestError(429, "通知正在处理，或刚刚已试发。请稍后重试。");

  try {
    await sendMessage(env, previous, {
      merchant: "VPS 库存监控", product: "微信推送测试", price: "见看板", time: formatTime(now),
    });
  } catch (error) {
    if (!(error instanceof DeliveryError)) throw error;
    throw new RequestError(502, formatProblem(error));
  } finally {
    await db.prepare("UPDATE wechat_alert SET lease_until = 0 WHERE id = 1 AND revision = ?")
      .bind(previous.revision).run();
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
  if (!current.secret_box || !Object.keys(merchants).length || current.retry_at > now) return;

  const lease = await db.prepare(`UPDATE wechat_alert SET lease_until = ?
    WHERE id = 1 AND revision = ? AND cursor = ? AND lease_until < ? AND retry_at <= ?`)
    .bind(now + 50_000, current.revision, current.cursor, now, now).run();
  if (!lease.meta.changes) return;

  try {
    const data = await fetchEvents({ since: current.cursor, limit: 100 });
    const alerts = chooseRestocks(data.events, merchants, current.cursor, Date.now());
    if (alerts.length) await sendMessage(env, current, restockMessage(alerts));
    await db.prepare(`UPDATE wechat_alert SET cursor = ?, last_checked_at = ?, last_sent_at = ?,
      lease_until = 0, retry_at = 0, problem = '' WHERE id = 1 AND revision = ?`)
      .bind(Math.max(current.cursor, data.next), Date.now(), alerts.length ? Date.now() : current.last_sent_at, current.revision).run();
  } catch (error) {
    if (error instanceof RequestError && error.status === 409) return;
    const delivery = error instanceof DeliveryError;
    const problem = delivery ? formatProblem(error) : "库存事件暂时无法同步，下一轮会重试。";
    let retryAt = delivery ? Date.now() + 120_000 : 0;
    if (delivery && error.code === 45009) retryAt = Math.ceil((Date.now() + 8 * 3_600_000) / day) * day - 8 * 3_600_000;
    await db.prepare(`UPDATE wechat_alert SET lease_until = 0, problem = ?, retry_at = ?
      WHERE id = 1 AND revision = ?`).bind(problem, retryAt, current.revision).run();
  }
}

async function handleRequest(request, env) {
  const path = new URL(request.url).pathname;
  const origin = request.headers.get("Origin");
  if (origin && origin !== siteOrigin) return json({ error: "不支持此来源。" }, 403);
  if (request.method === "OPTIONS" && origin === siteOrigin) return preflight();

  if (path === "/health" && request.method === "GET") {
    return json({ ready: configured(env), channel: "wechat-official" }, 200, origin);
  }
  if (!configured(env)) return json({ error: "通知服务尚未配置。" }, 503, origin);
  if (!(await authorized(request, env))) return json({ error: "配对码有误。" }, 401, origin);

  try {
    await initialize(env.DB);
    if (path === "/api/settings" && request.method === "GET") {
      return json(settingsForBrowser(await currentSettings(env.DB)), 200, origin);
    }
    if (path === "/api/settings" && request.method === "PUT") {
      return json(await saveSettings(env, await readJson(request)), 200, origin);
    }
    if (path === "/api/settings" && request.method === "DELETE") {
      await env.DB.prepare(`UPDATE wechat_alert SET
        account = '{}', secret_box = '', access_box = '', access_until = 0,
        merchants = '{}', revision = revision + 1, lease_until = 0,
        last_checked_at = 0, last_sent_at = 0, last_test_at = 0, retry_at = 0, problem = ''
        WHERE id = 1`).run();
      return json(settingsForBrowser(await currentSettings(env.DB)), 200, origin);
    }
    if (path === "/api/test" && request.method === "POST") {
      return json(await sendTest(env), 202, origin);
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
