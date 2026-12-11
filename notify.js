const worker = "https://vps-stock-notify.dyolem9.workers.dev";
const pairingKey = "vps-stock-monitor:notify-pairing";
const pairingPattern = /^[A-Za-z0-9_-]{32}$/;
const displayDate = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const byId = id => document.getElementById(id);
const dialog = byId("notify-dialog");
const pair = byId("notify-pair");
const settings = byId("notify-settings");
const mode = byId("notify-mode");
const appSecret = byId("notify-app-secret");
const roles = ["merchant", "product", "price", "time"];
const merchantList = byId("notify-merchants");
const feedback = byId("notify-feedback");
const test = byId("notify-test");
const unbind = byId("notify-unbind");

let accessCode = "";
let current = null;
let merchants = [];
let selected = new Set();
let busy = false;

try {
  accessCode = sessionStorage.getItem(pairingKey) ?? "";
} catch {
  // Pairing still works for this page with storage disabled.
}

const linkCode = new URLSearchParams(location.hash.slice(1)).get("notify");
if (linkCode && pairingPattern.test(linkCode)) {
  accessCode = linkCode;
  history.replaceState(null, "", location.pathname + location.search);
}

function showFeedback(message, error = false) {
  feedback.textContent = message;
  feedback.dataset.error = String(error);
  feedback.hidden = !message;
}

function setBusy(value) {
  busy = value;
  pair.querySelector("button").disabled = value;
  settings.querySelector("button[type='submit']").disabled = value;
  test.disabled = value || !current?.bound;
  unbind.disabled = value;
}

async function notifyRequest(path, method = "GET", payload) {
  const headers = { Authorization: `Bearer ${accessCode}` };
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(new URL(path, worker), {
    method,
    headers,
    cache: "no-store",
    credentials: "omit",
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(28_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = new Error(data?.error ?? "通知服务暂时不可用。");
    error.status = response.status;
    throw error;
  }
  return data;
}

function updateCount() {
  byId("notify-count").textContent = `已选 ${selected.size} 家`;
}

function showMerchants() {
  const term = byId("notify-search").value.trim().toLocaleLowerCase();
  const visible = merchants.filter(merchant =>
    `${merchant.name} ${merchant.id}`.toLocaleLowerCase().includes(term));
  const labels = visible.map(merchant => {
    const label = document.createElement("label");
    label.className = "notify-merchant";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = merchant.id;
    checkbox.checked = selected.has(merchant.id);
    label.append(checkbox, document.createTextNode(merchant.name));
    return label;
  });
  if (!labels.length) {
    const empty = document.createElement("p");
    empty.className = "notify-merchant-empty";
    empty.textContent = merchants.length ? "没有匹配的商家。" : "正在读取商家…";
    labels.push(empty);
  }
  merchantList.replaceChildren(...labels);
  updateCount();
}

function showSettings(data) {
  if (data.provider !== "wechat-official") throw new Error("微信通知正在升级，请稍后刷新。");
  current = data;
  selected = new Set(data.merchantIds);
  if (data.bound && selected.size) {
    byId("notify-state").textContent = `已订阅 ${selected.size} 家`;
  } else {
    byId("notify-state").textContent = data.bound ? "已配置 · 暂停" : "等待配置微信账号";
  }
  byId("notify-last-check").textContent = data.lastCheckedAt
    ? `最近检查 ${displayDate.format(data.lastCheckedAt)}` : "";
  mode.value = data.account.mode ?? "sandbox";
  byId("notify-app-id").value = data.account.appId ?? "";
  byId("notify-open-id").value = data.account.openId ?? "";
  byId("notify-template-id").value = data.account.templateId ?? "";
  for (const role of roles) byId(`notify-field-${role}`).value = data.account.fields?.[role] ?? "";
  appSecret.required = !data.bound;
  appSecret.placeholder = data.bound ? "已保存，留空沿用" : "加密保存在你的云端";
  appSecret.value = "";
  showAccountMode();
  test.disabled = !data.bound;
  unbind.hidden = !data.bound;
  pair.hidden = true;
  settings.hidden = false;
  showMerchants();
}

function showAccountMode() {
  const service = mode.value === "service";
  byId("notify-sandbox-fields").hidden = service;
  byId("notify-service-fields").hidden = !service;
}

async function loadMerchants() {
  const response = await fetch("https://stockping.meowvps.com/v1/merchants", {
    credentials: "omit", signal: AbortSignal.timeout(14_000),
  });
  if (!response.ok) throw new Error("无法读取可订阅的商家。");
  const data = await response.json();
  if (!Array.isArray(data.merchants)) throw new Error("无法读取可订阅的商家。");
  const featured = ["yunyoo", "dmit", "vmiss", "bwh"];
  const priority = id => featured.includes(id) ? featured.indexOf(id) : featured.length;
  merchants = data.merchants
    .filter(merchant => typeof merchant?.id === "string" && typeof merchant?.name === "string")
    .map(merchant => ({ id: merchant.id, name: merchant.id === "bwh" ? "搬瓦工" : merchant.name }))
    .sort((a, b) => priority(a.id) - priority(b.id) || a.name.localeCompare(b.name, "zh-CN"));
  if (!merchants.length) throw new Error("暂时没有可订阅的商家。");
  showMerchants();
}

async function pairDevice() {
  if (!pairingPattern.test(accessCode) || busy) return;
  setBusy(true);
  showFeedback("正在连接通知服务…");
  try {
    const data = await notifyRequest("/api/settings");
    try {
      sessionStorage.setItem(pairingKey, accessCode);
    } catch {
      // The active code is still available for this page.
    }
    byId("notify-code").value = "";
    showSettings(data);
    showFeedback(data.problem, Boolean(data.problem));
    if (!merchants.length) {
      try {
        await loadMerchants();
      } catch {
        merchants = [...selected].map(id => ({ id, name: id }));
        showMerchants();
        if (!merchants.length) merchantList.textContent = "商家列表暂不可用。";
        showFeedback("商家列表加载失败。重新打开设置可再试。", true);
      }
    }
  } catch (error) {
    if (error.status === 401) {
      accessCode = "";
      try {
        sessionStorage.removeItem(pairingKey);
      } catch {
        // Nothing else is stored.
      }
    }
    pair.hidden = false;
    settings.hidden = true;
    showFeedback(error.message === "Failed to fetch" ? "无法连接通知服务。" : error.message, true);
  } finally {
    setBusy(false);
  }
}

async function openDialog() {
  if (!dialog.open) dialog.showModal();
  if (accessCode) await pairDevice();
}

byId("open-notify").addEventListener("click", openDialog);
byId("close-notify").addEventListener("click", () => dialog.close());
mode.addEventListener("change", showAccountMode);
byId("notify-copy-template").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(byId("notify-template-code").textContent);
    showFeedback("模板正文已复制。");
  } catch {
    showFeedback("请选择上面的模板正文并复制。", true);
  }
});
pair.addEventListener("submit", event => {
  event.preventDefault();
  accessCode = byId("notify-code").value.trim();
  if (!pairingPattern.test(accessCode)) {
    showFeedback("请输入有效的私人配对码。", true);
    return;
  }
  pairDevice();
});
byId("notify-search").addEventListener("input", showMerchants);
merchantList.addEventListener("change", event => {
  const checkbox = event.target;
  if (!checkbox.matches("input[type='checkbox']")) return;
  if (checkbox.checked) selected.add(checkbox.value);
  else selected.delete(checkbox.value);
  updateCount();
});
settings.addEventListener("submit", async event => {
  event.preventDefault();
  if (busy) return;
  setBusy(true);
  showFeedback("正在保存…");
  try {
    const data = await notifyRequest("/api/settings", "PUT", {
      account: {
        mode: mode.value,
        appId: byId("notify-app-id").value.trim(),
        openId: byId("notify-open-id").value.trim(),
        templateId: byId("notify-template-id").value.trim(),
        fields: Object.fromEntries(roles.map(role => [role, byId(`notify-field-${role}`).value.trim()])),
      },
      appSecret: appSecret.value.trim(),
      merchantIds: [...selected],
    });
    showSettings(data);
    showFeedback(data.merchantIds.length ? "订阅已保存。" : "设置已保存。选择商家后开始通知。");
  } catch (error) {
    showFeedback(error.message, true);
  } finally {
    setBusy(false);
  }
});
test.addEventListener("click", async () => {
  if (busy) return;
  setBusy(true);
  showFeedback("正在发送测试通知…");
  try {
    await notifyRequest("/api/test", "POST");
    showFeedback("微信公众平台已接收测试请求。请查看手机微信。");
  } catch (error) {
    showFeedback(error.message, true);
  } finally {
    setBusy(false);
  }
});
unbind.addEventListener("click", async () => {
  if (busy || !window.confirm("解除绑定会清除微信账号凭据和商家订阅。继续解除？")) return;
  setBusy(true);
  try {
    showSettings(await notifyRequest("/api/settings", "DELETE"));
    showFeedback("已解除绑定。");
  } catch (error) {
    showFeedback(error.message, true);
  } finally {
    setBusy(false);
  }
});

if (linkCode && accessCode) openDialog();
