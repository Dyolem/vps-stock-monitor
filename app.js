const apiBase = "https://stockping.meowvps.com/";
const refreshInterval = 60_000;
const pageSize = 12;
const eventLimit = 180;
const initialEventCount = 8;
const storageKey = "vps-stock-monitor:watchlist";
const numberFormat = new Intl.NumberFormat("zh-CN");
const clockFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit",
});
const nameOrder = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const statusLabels = {
  in_stock: "有货",
  preorder: "预订",
  sold_out: "售罄",
  unknown: "未知",
};
const connectionLabels = {
  connecting: "正在连接",
  live: "实时推送",
  polling: "实时轮询",
  reconnecting: "正在重连",
};

const elements = Object.fromEntries([
  "connection", "connection-label", "sync-time", "refresh", "refresh-label",
  "merchant-count", "merchant-detail", "product-count", "sold-out-detail",
  "available-count", "availability", "availability-label", "latest-restock", "latest-restock-detail",
  "stock-notice", "match-count", "watch-filter", "watch-count", "search",
  "merchant-filter", "status-filter", "filters-status", "inventory-heading", "stock-table", "product-rows",
  "table-range", "prev-page", "next-page", "page-number", "event-filter",
  "event-scope", "events-mode", "event-notice", "event-list", "event-count", "more-events",
].map(id => [id, document.getElementById(id)]));

const state = {
  products: new Map(),
  merchants: new Map(),
  watchlist: readWatchlist(),
  events: [],
  cursor: null,
  snapshotTime: 0,
  refreshing: false,
  productError: false,
  merchantError: false,
  merchantsLoaded: false,
  eventError: false,
  transport: "connecting",
  query: "",
  merchant: "",
  status: "",
  starredOnly: false,
  eventType: "",
  page: 1,
  visibleEventCount: initialEventCount,
};

let pendingRender = 0;
let previousRows = "";
let previousEventList = "";
let previousMerchantOptions = "";

function readWatchlist() {
  try {
    const entries = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return new Set(Array.isArray(entries) ? entries.filter(item => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

function saveWatchlist() {
  try {
    localStorage.setItem(storageKey, JSON.stringify([...state.watchlist]));
  } catch {
    // The watchlist still works for the current page if browser storage is blocked.
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function safeLink(value) {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : "";
  } catch {
    return "";
  }
}

function timestamp(value) {
  return Date.parse(value ?? "") || 0;
}

function displayTime(value) {
  const time = typeof value === "number" ? value : timestamp(value);
  return time ? clockFormat.format(time) : "—";
}

function stockStatus(product) {
  return Object.hasOwn(statusLabels, product.status) ? product.status : "unknown";
}

function apiUrl(path, params = {}) {
  const url = new URL(path, apiBase);
  url.search = new URLSearchParams(params);
  return url;
}

async function getJson(path, { params, timeout = 15_000, cache = "default" } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(apiUrl(path, params), {
      cache,
      credentials: "omit",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function getList(path, key) {
  const result = await getJson(path, { cache: "no-cache" });
  if (!Array.isArray(result[key])) throw new Error(`Invalid ${key} response`);
  return result[key];
}

function validProduct(product) {
  return typeof product?.id === "string" && typeof product?.name === "string";
}

function validEvent(event) {
  return Number.isSafeInteger(event?.seq) && event.seq > 0
    && (event.type === "restock" || event.type === "soldout");
}

function applyEventProduct(event, allowNew = false) {
  const product = event.product;
  if (!validProduct(product) || product.id !== event.id) return;

  const previous = state.products.get(product.id);
  if (!previous && !allowNew) return;

  // Event responses can include a product observation newer than the event itself.
  const observed = Math.max(timestamp(product.last_checked), timestamp(event.ts));
  const existing = Math.max(timestamp(previous?.last_checked), timestamp(previous?.last_change));
  if (observed >= existing) state.products.set(product.id, product);
}

async function refreshSnapshot() {
  if (state.refreshing) return;
  state.refreshing = true;
  const cursorAtStart = state.cursor;
  scheduleRender();
  const [products, merchants] = await Promise.allSettled([
    getList("/v1/products", "products"),
    getList("/v1/merchants", "merchants"),
  ]);

  state.productError = products.status === "rejected";
  state.merchantError = merchants.status === "rejected";
  if (products.status === "fulfilled") {
    state.products = new Map(products.value.filter(validProduct).map(product => [product.id, product]));
    for (const event of [...state.events].reverse()) {
      const arrivedDuringRefresh = cursorAtStart !== null && event.seq > cursorAtStart;
      applyEventProduct(event, arrivedDuringRefresh);
    }
    state.snapshotTime = Date.now();
  }
  if (merchants.status === "fulfilled") {
    state.merchants = new Map(merchants.value.filter(merchant => typeof merchant?.id === "string")
      .map(merchant => [merchant.id, merchant]));
    state.merchantsLoaded = true;
  }

  state.refreshing = false;
  scheduleRender();
}

async function getEvents(params, timeout = 15_000) {
  const data = await getJson("/v1/events", { params, timeout, cache: "no-store" });
  if (!Array.isArray(data.events) || !Number.isSafeInteger(data.next) || data.next < 0) {
    throw new Error("Invalid events response");
  }
  return data;
}

async function loadRecentEvents() {
  const data = await getEvents({ limit: eventLimit });
  state.events = data.events.filter(validEvent).sort((a, b) => b.seq - a.seq);
  state.cursor = Math.max(data.next, state.events[0]?.seq ?? 0);
  state.eventError = false;
  for (const event of [...state.events].reverse()) applyEventProduct(event);
  scheduleRender();
}

function acceptLiveEvents(events, next) {
  const ordered = events.filter(validEvent).sort((a, b) => a.seq - b.seq);
  const received = [];
  for (const event of ordered) {
    if (event.seq <= state.cursor) continue;
    state.cursor = event.seq;
    received.push(event);
    if (state.snapshotTime) applyEventProduct(event, true);
  }
  state.cursor = Math.max(state.cursor, next ?? 0);
  if (received.length) {
    state.events = received.reverse().concat(state.events).slice(0, eventLimit);
    scheduleRender();
  }
}

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function setTransport(transport, eventError = false) {
  state.transport = transport;
  state.eventError = eventError;
  scheduleRender();
}

function listenToStream() {
  return new Promise(resolve => {
    let stream;
    try {
      stream = new EventSource(apiUrl("/v1/stream", { since: state.cursor }));
    } catch {
      resolve();
      return;
    }
    const openTimeout = setTimeout(finish, 12_000);

    function finish() {
      clearTimeout(openTimeout);
      stream.close();
      resolve();
    }

    function onEvent(message) {
      let event;
      try {
        event = JSON.parse(message.data);
      } catch {
        return;
      }
      acceptLiveEvents([event]);
    }

    stream.onopen = () => {
      clearTimeout(openTimeout);
      setTransport("live");
    };
    stream.onerror = finish;
    stream.addEventListener("restock", onEvent);
    stream.addEventListener("soldout", onEvent);
    stream.onmessage = onEvent;
  });
}

async function monitorEvents() {
  let retryDelay = 2_000;
  while (state.cursor === null) {
    try {
      await loadRecentEvents();
    } catch {
      setTransport("reconnecting", true);
      await delay(retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30_000);
    }
  }

  retryDelay = 2_000;
  if (typeof EventSource === "function") await listenToStream();
  setTransport("reconnecting");
  let nextStreamAttempt = Date.now() + 120_000;

  while (true) {
    try {
      const data = await getEvents({ since: state.cursor, wait: 25, limit: 200 }, 38_000);
      acceptLiveEvents(data.events, data.next);
      setTransport("polling");
      retryDelay = 2_000;

      if (typeof EventSource === "function" && Date.now() >= nextStreamAttempt) {
        await listenToStream();
        setTransport("reconnecting");
        nextStreamAttempt = Date.now() + 120_000;
      } else if (data.events.length === 0) {
        await delay(750);
      }
    } catch {
      setTransport("reconnecting", true);
      await delay(retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30_000);
    }
  }
}

function setNotice(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function renderTransport() {
  const online = navigator.onLine;
  elements.connection.dataset.mode = online ? state.transport : "offline";
  elements["connection-label"].textContent = online ? connectionLabels[state.transport] : "网络离线";
  elements["events-mode"].textContent = online ? connectionLabels[state.transport] : "网络离线";
  const eventMessage = state.eventError
    ? (state.cursor === null ? "暂时无法读取事件，正在重试。" : "事件连接中断，正在续传。")
    : "";
  setNotice(elements["event-notice"], eventMessage);
}

function renderSummary() {
  let available = 0;
  let soldOut = 0;
  for (const product of state.products.values()) {
    if (product.status === "in_stock") available++;
    if (product.status === "sold_out") soldOut++;
  }

  const total = state.products.size;
  const online = [...state.merchants.values()].filter(merchant => merchant.online === true).length;
  const offline = [...state.merchants.values()].filter(merchant => merchant.online === false).length;
  const availability = total ? Math.round(available / total * 100) : 0;
  const restock = state.events.find(event => event.type === "restock" && timestamp(event.ts));
  const ready = Boolean(state.snapshotTime);

  elements["merchant-count"].textContent = state.merchantsLoaded ? numberFormat.format(state.merchants.size) : "—";
  elements["merchant-detail"].textContent = state.merchantsLoaded
    ? `${numberFormat.format(online)} 家采集在线`
    : (state.merchantError ? "商家数据暂不可用" : "正在读取");
  elements["product-count"].textContent = ready ? numberFormat.format(total) : "—";
  elements["sold-out-detail"].textContent = ready
    ? `${numberFormat.format(soldOut)} 个已售罄`
    : (state.productError ? "库存暂不可用" : "正在读取");
  elements["available-count"].textContent = ready ? numberFormat.format(available) : "—";
  elements.availability.value = availability;
  elements["availability-label"].textContent = ready ? `${availability}% 有货` : "—";
  elements["latest-restock"].textContent = restock ? displayTime(restock.ts) : "—";
  elements["latest-restock-detail"].textContent = restock
    ? `${dateFormat.format(timestamp(restock.ts))} · ${restock.product?.name ?? restock.id ?? "补货"}`
    : (state.cursor === null ? "等待事件数据" : "暂无近期补货");
  elements["latest-restock-detail"].title = elements["latest-restock-detail"].textContent;
  elements["sync-time"].textContent = ready
    ? `库存同步于 ${displayTime(state.snapshotTime)}`
    : (state.productError ? "库存同步失败" : "正在读取库存");
  elements.refresh.disabled = state.refreshing;
  elements.refresh.setAttribute("aria-busy", String(state.refreshing));
  elements["refresh-label"].textContent = state.refreshing ? "刷新中" : "刷新库存";

  if (state.productError) {
    setNotice(elements["stock-notice"], ready ? "库存刷新失败，正在显示上次同步结果。" : "无法读取库存，可以手动刷新重试。");
  } else if (state.merchantError) {
    setNotice(elements["stock-notice"], "商家采集状态暂不可用。");
  } else if (offline) {
    setNotice(elements["stock-notice"], `${offline} 家商家采集离线，其库存显示最近一次采集结果。`);
  } else {
    setNotice(elements["stock-notice"], "");
  }
}

function merchantName(id, fallback = id) {
  if (id === "bwh") return "搬瓦工";
  return state.merchants.get(id)?.name || fallback || "未知商家";
}

function renderFilters() {
  const vendors = new Map([...state.merchants.keys()].map(id => [id, merchantName(id)]));
  for (const product of state.products.values()) {
    if (product.merchant && !vendors.has(product.merchant)) {
      vendors.set(product.merchant, merchantName(product.merchant, product.merchant_name));
    }
  }
  if (state.merchant && !vendors.has(state.merchant)) state.merchant = "";

  const priority = ["dmit", "vmiss", "bwh"];
  const featured = priority.filter(id => vendors.has(id));
  const ordered = [...vendors.entries()].filter(([id]) => !featured.includes(id))
    .sort(([, a], [, b]) => nameOrder.compare(a, b));
  const options = [["", "全部商家"], ...featured.map(id => [id, vendors.get(id)]), ...ordered]
    .map(([id, label]) => `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`).join("");
  if (options !== previousMerchantOptions) {
    elements["merchant-filter"].innerHTML = options;
    previousMerchantOptions = options;
  }
  elements["merchant-filter"].value = state.merchant;
  elements["watch-count"].textContent = state.watchlist.size;
  for (const button of elements["watch-filter"].querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String((button.dataset.watch === "starred") === state.starredOnly));
  }
}

function filteredProducts() {
  const tokens = state.query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const products = [...state.products.values()].filter(product => {
    if (state.starredOnly && !state.watchlist.has(product.id)) return false;
    if (state.merchant && product.merchant !== state.merchant) return false;
    if (state.status && stockStatus(product) !== state.status) return false;
    if (tokens.length === 0) return true;
    const haystack = [
      product.id, product.name, product.merchant_name, merchantName(product.merchant),
      product.line, product.spec_text, product.price?.text,
    ].join(" ").toLocaleLowerCase();
    return tokens.every(token => haystack.includes(token));
  });
  return products.sort((a, b) => timestamp(b.last_change) - timestamp(a.last_change)
    || Number(b.status === "in_stock") - Number(a.status === "in_stock")
    || nameOrder.compare(a.name, b.name));
}

function renderProductRow(product) {
  const status = stockStatus(product);
  const isStarred = state.watchlist.has(product.id);
  const vendor = merchantName(product.merchant, product.merchant_name);
  const vendorOffline = state.merchants.get(product.merchant)?.online === false;
  const planLink = safeLink(product.url);
  const checked = product.last_checked;
  const stockDetail = status === "in_stock" && product.unlimited ? "不限量"
    : status === "in_stock" && Number.isInteger(product.stock_qty) && product.stock_qty > 0 ? `余 ${product.stock_qty}` : "";
  const favoriteLabel = isStarred ? "取消关注" : "关注";
  return `<tr class="product-row" role="row">
    <td class="product-plan" role="cell">
      <span class="product-name">${escapeHtml(product.name)}</span>
      <span class="product-vendor" title="ID ${escapeHtml(product.id)} · 采集时间 ${escapeHtml(checked ?? "未知")}">
        ${escapeHtml(vendor)}${checked ? ` · <time datetime="${escapeHtml(checked)}">${displayTime(checked)}</time>` : ""}
      </span>
    </td>
    <td class="product-spec" role="cell">${escapeHtml(product.spec_text || "—")}</td>
    <td class="product-price" role="cell">${escapeHtml(product.price?.text || "—")}</td>
    <td class="product-stock" role="cell">
      <span class="stock-label stock-label--${status}">${statusLabels[status]}</span>
      ${stockDetail ? `<span class="subline">${stockDetail}</span>` : ""}
      ${vendorOffline ? '<span class="subline stale">采集离线</span>' : ""}
    </td>
    <td class="product-operations" role="cell"><div class="product-actions">
      ${planLink ? `<a href="${escapeHtml(planLink)}" target="_blank" rel="noopener noreferrer" aria-label="查看 ${escapeHtml(product.name)} 的商家页面">查看</a>` : ""}
      <button type="button" class="favorite" data-favorite="${escapeHtml(product.id)}"
        aria-pressed="${isStarred}" aria-label="${favoriteLabel} ${escapeHtml(product.name)}" title="${favoriteLabel}">
        <span aria-hidden="true">${isStarred ? "★" : "☆"}</span>
      </button>
    </div></td>
  </tr>`;
}

function renderProducts() {
  const products = filteredProducts();
  const ready = Boolean(state.snapshotTime);
  const pageCount = Math.max(1, Math.ceil(products.length / pageSize));
  state.page = Math.min(state.page, pageCount);
  const first = (state.page - 1) * pageSize;
  const page = products.slice(first, first + pageSize);
  let message = "没有符合筛选条件的套餐。";
  if (!ready) message = state.productError ? "库存加载失败，请点击刷新库存。" : "正在加载套餐…";
  if (ready && state.starredOnly && state.watchlist.size === 0) message = "点击套餐旁的 ☆ 添加关注。";
  const rows = page.length ? page.map(renderProductRow).join("")
    : `<tr><td class="table-message" colspan="5">${message}</td></tr>`;

  if (rows !== previousRows) {
    const focusedProduct = document.activeElement?.dataset.favorite;
    elements["product-rows"].innerHTML = rows;
    if (focusedProduct !== undefined) {
      const focused = [...elements["product-rows"].querySelectorAll(".favorite")]
        .find(button => button.dataset.favorite === focusedProduct);
      (focused ?? elements["inventory-heading"]).focus({ preventScroll: true });
    }
    previousRows = rows;
  }
  elements["stock-table"].setAttribute("aria-busy", String(!ready && !state.productError));
  elements["match-count"].textContent = ready ? numberFormat.format(products.length) : "—";
  const announcement = ready ? `找到 ${numberFormat.format(products.length)} 个套餐` : "";
  if (elements["filters-status"].textContent !== announcement) elements["filters-status"].textContent = announcement;
  elements["table-range"].textContent = page.length
    ? `${numberFormat.format(first + 1)}–${numberFormat.format(first + page.length)} / ${numberFormat.format(products.length)}`
    : (ready ? "0 个匹配" : (state.productError ? "库存不可用" : "等待库存数据"));
  elements["page-number"].textContent = ready && products.length ? `${state.page} / ${pageCount}` : "—";
  elements["prev-page"].disabled = state.page <= 1;
  elements["next-page"].disabled = state.page >= pageCount;
}

function renderEvent(event) {
  const product = event.product;
  const vendor = merchantName(event.merchant ?? product?.merchant, product?.merchant_name);
  const link = safeLink(product?.url);
  const name = escapeHtml(product?.name ?? event.id ?? "未知套餐");
  const date = timestamp(event.ts);
  const time = date ? `${dateFormat.format(date)} ${displayTime(date)}` : "—";
  return `<li class="event-row event-row--${event.type}">
    <div class="event-top"><span>${escapeHtml(vendor)}</span><time datetime="${escapeHtml(event.ts)}">${time}</time></div>
    <div class="event-bottom">
      <span class="event-name">${link ? `<a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer">${name}</a>` : name}</span>
      <span class="event-tag event-tag--${event.type}">${event.type === "restock" ? "补货" : "售罄"}</span>
    </div>
  </li>`;
}

function renderEventList() {
  const events = state.events.filter(event => {
    if (state.eventType && event.type !== state.eventType) return false;
    if (state.merchant && (event.merchant ?? event.product?.merchant) !== state.merchant) return false;
    return !state.starredOnly || state.watchlist.has(event.id);
  });
  const visible = events.slice(0, state.visibleEventCount);
  let message = "近期没有匹配的库存事件。";
  if (state.cursor === null) message = state.eventError ? "等待事件接口恢复。" : "正在加载事件…";
  const markup = visible.length ? visible.map(renderEvent).join("") : `<li class="event-empty">${message}</li>`;
  if (markup !== previousEventList) {
    elements["event-list"].innerHTML = markup;
    previousEventList = markup;
  }

  const vendor = state.merchant ? merchantName(state.merchant) : "全部商家";
  elements["event-scope"].textContent = state.starredOnly ? `${vendor} · 关注套餐` : vendor;
  elements["event-list"].setAttribute("aria-busy", String(state.cursor === null && !state.eventError));
  elements["event-count"].textContent = state.cursor === null
    ? "等待事件数据"
    : `近期匹配 ${numberFormat.format(events.length)} 条`;
  elements["more-events"].hidden = visible.length >= events.length;
}

function scheduleRender() {
  if (pendingRender) return;
  pendingRender = requestAnimationFrame(() => {
    pendingRender = 0;
    renderTransport();
    renderSummary();
    renderFilters();
    renderProducts();
    renderEventList();
  });
}

function resetPagination() {
  state.page = 1;
  state.visibleEventCount = initialEventCount;
  scheduleRender();
}

function changePage(direction) {
  state.page += direction;
  scheduleRender();
  elements["inventory-heading"].focus();
}

elements.refresh.addEventListener("click", refreshSnapshot);
elements.search.addEventListener("input", event => {
  state.query = event.target.value.trim();
  resetPagination();
});
elements["merchant-filter"].addEventListener("change", event => {
  state.merchant = event.target.value;
  resetPagination();
});
elements["status-filter"].addEventListener("change", event => {
  state.status = event.target.value;
  resetPagination();
});
elements["watch-filter"].addEventListener("click", event => {
  const button = event.target.closest("button[data-watch]");
  if (!button) return;
  state.starredOnly = button.dataset.watch === "starred";
  resetPagination();
});
elements["product-rows"].addEventListener("click", event => {
  const button = event.target.closest("button[data-favorite]");
  if (!button) return;
  const id = button.dataset.favorite;
  if (state.watchlist.has(id)) state.watchlist.delete(id);
  else state.watchlist.add(id);
  saveWatchlist();
  scheduleRender();
});
elements["event-filter"].addEventListener("change", event => {
  state.eventType = event.target.value;
  state.visibleEventCount = initialEventCount;
  scheduleRender();
});
elements["more-events"].addEventListener("click", () => {
  state.visibleEventCount += initialEventCount;
  scheduleRender();
});
elements["prev-page"].addEventListener("click", () => changePage(-1));
elements["next-page"].addEventListener("click", () => changePage(1));

window.addEventListener("offline", scheduleRender);
window.addEventListener("online", () => {
  scheduleRender();
  refreshSnapshot();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - state.snapshotTime >= refreshInterval) refreshSnapshot();
});
setInterval(() => {
  if (!document.hidden && navigator.onLine) refreshSnapshot();
}, refreshInterval);

refreshSnapshot();
monitorEvents();
