/**
 * index.js — Worker اصلی Chop (پورت main.py)
 */
import { createSessionCookie, verifySessionCookie, parseCookies } from "./authcookie.js";
import { getStore, ChopStore } from "./store.js";
import { handleWsRelay } from "./wsrelay.js";
import { buildLinks, subscriptionUrl } from "./linkbuilder.js";
import * as bot from "./bot.js";
import * as ui from "./ui.js";

export { ChopStore };

const WS_PATH = "/ws";
const DEFAULT_CLEAN_IP_LIST_URL = "https://hoplimit.shop/ips.txt";

function json(data, init = {}) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { "Content-Type": "application/json; charset=utf-8", ...(init.headers || {}) },
  });
}

function html(str, init = {}) {
  return new Response(str, {
    ...init,
    headers: { "Content-Type": "text/html; charset=utf-8", ...(init.headers || {}) },
  });
}

function errorJson(status, detail) {
  return json({ detail }, { status });
}

function hostOf(request, env) {
  return env.PUBLIC_HOST || new URL(request.url).host;
}

async function requireAdmin(request, env) {
  const cookies = parseCookies(request.headers.get("Cookie") || "");
  const secret = env.SESSION_SECRET || "chop-dev-secret-change-me";
  return verifySessionCookie(cookies["chop_session"] || "", secret);
}

function setSessionCookie(resp, token) {
  resp.headers.append(
    "Set-Cookie",
    `chop_session=${token}; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 60 * 12}; Path=/`
  );
  return resp;
}

function clearSessionCookie(resp) {
  resp.headers.append("Set-Cookie", "chop_session=; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Path=/");
  return resp;
}

// ── config helpers ─────────────────────────────────────────────────────
function parseCleanIps(raw) {
  return String(raw || "")
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}
const parseList = parseCleanIps; // نام عمومی‌تر، برای پروکسی‌ها هم استفاده می‌شه

// از کد کشور (۲ حرفی) ایموجی پرچم می‌سازه — بدون نیاز به لیست ثابت.
function publicConfig(config, host) {
  const links = buildLinks(config, host);
  return {
    id: config.id,
    name: config.name,
    uuid: config.uuid,
    enabled: config.enabled !== false,
    created_at: config.created_at,
    expires_at: config.expires_at,
    traffic_limit_bytes: config.traffic_limit_bytes || 0,
    used_bytes: config.used_bytes || 0,
    ip_limit: config.ip_limit || 0,
    fingerprint: config.fingerprint || "chrome",
    alpn: config.alpn || "http/1.1",
    port: config.port || 443,
    transport: config.transport || "ws",
    proxy: (config.proxies && config.proxies[0]) || config.proxy || "",
    proxies: config.proxies || (config.proxy ? [config.proxy] : []),
    clean_ips: config.clean_ips || [],
    location: config.location || "",
    ip_operator: config.ip_operator || "all",
    ip_count: config.ip_count || 20,
    auto_rotate_ip: !!config.auto_rotate_ip,
    rotate_minutes: config.rotate_minutes || 0,
    last_rotate_time: config.last_rotate_time || 0,
    link: links[0],
    links,
    sub_url: subscriptionUrl(config, host),
  };
}

// محتوای سابسکریپشن یک کانفیگ: همون buildLinks (یک لینک vless به ازای هر
// آی‌پی تمیز — دقیقاً همون کاری که پنل مبدا با «۱۰۰ کانفیگ روی آی‌پی‌های
// مختلف» انجام می‌داد)، Base64 شده طبق استاندارد subscription.
function buildSubscriptionResponse(config, host) {
  const links = buildLinks(config, host);
  const content = links.join("\n");
  const b64 = btoa(unescape(encodeURIComponent(content)));

  const usedBytes = Math.floor(config.used_bytes || 0);
  const totalBytes = config.traffic_limit_bytes || 0;
  const expire = config.expires_at ? Math.floor(config.expires_at) : 0;
  const userInfo = `upload=0; download=${usedBytes}; total=${totalBytes}; expire=${expire}`;

  return new Response(b64, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Subscription-Userinfo": userInfo,
      "Profile-Title": `base64:${btoa(unescape(encodeURIComponent(config.name)))}`,
      "Profile-Update-Interval": "6",
    },
  });
}

function botWebhookUrl(host, secret) {
  return `https://${host}/bot/webhook/${secret}`;
}

// ── چرخش خودکار «آی‌پی تمیز» (auto_rotate_ip) ──────────────────────────
// دقیقاً مثل سورس نمونه: فایلی با فرمت بلوک‌های جداشده با «----------» که
// هر بلوک یک خط «# نامِ‌گروه» و چند خط IP داره (خطوطی که با [source شروع
// می‌شن نادیده گرفته می‌شن). این تابع هم برای پیکر توی پنل استفاده می‌شه
// هم برای چرخشِ خودکار سمت سرور.
function parseIpBlocks(text) {
  const blocks = text.split("----------");
  const out = {};
  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) continue;
    let opName = "Unknown";
    const ips = [];
    for (const line of lines) {
      if (line.includes("#")) opName = line.split("#")[1].trim();
      else if (!line.startsWith("[source")) ips.push(line);
    }
    if (ips.length) out[opName] = ips;
  }
  return out;
}

function pickRandomN(arr, n) {
  const uniq = [...new Set(arr)];
  if (n >= uniq.length) return uniq;
  const shuffled = uniq.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, n);
}

// روی هر ریکوئست صدا زده می‌شه ولی خودش داخلی نرخش رو به یک‌بار در دقیقه
// محدود می‌کنه (دقیقاً مثل سورس نمونه که به‌جای cron واقعی، هر ریکوئست رو
// بهونه می‌کنه) — پس نیازی به Cron Trigger توی wrangler.toml نیست.
async function maybeRotateCleanIps(env) {
  try {
    const store = getStore(env);
    const now = Date.now();
    const lastCheck = parseInt((await store.getSetting("last_ip_rotate_check")) || "0", 10);
    if (now - lastCheck < 60000) return;
    await store.setSetting("last_ip_rotate_check", String(now));

    const configs = await store.listConfigs();
    const due = configs.filter(
      (c) => c.auto_rotate_ip && c.rotate_minutes > 0 && now >= (c.last_rotate_time || 0) + c.rotate_minutes * 60000
    );
    if (!due.length) return;

    const listUrl = (await store.getSetting("clean_ip_list_url")) || DEFAULT_CLEAN_IP_LIST_URL;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let text;
    try {
      const resp = await fetch(listUrl, { signal: controller.signal });
      if (!resp.ok) return;
      text = await resp.text();
    } finally {
      clearTimeout(timer);
    }
    const grouped = parseIpBlocks(text);

    for (const c of due) {
      let pool = [];
      if (c.ip_operator === "all" || !c.ip_operator) {
        for (const ips of Object.values(grouped)) pool = pool.concat(ips);
      } else {
        pool = grouped[c.ip_operator] || [];
      }
      const picked = pickRandomN(pool, c.ip_count || 20);
      if (!picked.length) continue;
      c.clean_ips = picked;
      c.last_rotate_time = now;
      delete c.used_bytes; // این فیلد مشتق‌شده‌ست و جدا زیر usage: ذخیره می‌شه
      await store.saveConfig(c);
    }
  } catch {
    /* چرخش خودکار نباید کل ریکوئست رو خراب کنه */
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    ctx.waitUntil(maybeRotateCleanIps(env));

    try {
      // ── VLESS+WS relay ────────────────────────────────────────────
      if (path === WS_PATH) {
        return handleWsRelay(request, env);
      }

      // ── health ─────────────────────────────────────────────────────
      if (path === "/api/health" && method === "GET") {
        return json({ ok: true, service: "chop" });
      }

      // ── auth ───────────────────────────────────────────────────────
      if (path === "/api/login" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const username = body.username || "";
        const password = body.password || "";
        const adminUser = env.ADMIN_USER || "admin";
        const adminPass = env.ADMIN_PASS || "";

        if (!adminPass) {
          return errorJson(500, "ADMIN_PASS تنظیم نشده — آن را در Environment Variables ست کنید");
        }
        if (username !== adminUser || password !== adminPass) {
          return errorJson(401, "نام کاربری یا رمز عبور اشتباه است");
        }
        const secret = env.SESSION_SECRET || "chop-dev-secret-change-me";
        const token = await createSessionCookie(username, secret);
        return setSessionCookie(json({ ok: true }), token);
      }

      if (path === "/api/logout" && method === "POST") {
        return clearSessionCookie(json({ ok: true }));
      }

      // ── pages ──────────────────────────────────────────────────────
      if (path === "/" && method === "GET") {
        if (await requireAdmin(request, env)) {
          return Response.redirect(url.origin + "/dashboard", 302);
        }
        return html(ui.loginPage());
      }

      if (path === "/dashboard" && method === "GET") {
        if (!(await requireAdmin(request, env))) {
          return Response.redirect(url.origin + "/", 302);
        }
        return html(ui.dashboardPage());
      }

      // ── bot webhook (باید قبل از چک ادمین باشه، چون تلگرام صدا می‌زنه) ─
      if (path.startsWith("/bot/webhook/") && method === "POST") {
        const secretFromPath = path.slice("/bot/webhook/".length);
        const store = getStore(env);
        const settings = await store.getBotSettings();
        if (!settings.enabled || !settings.token || secretFromPath !== settings.secret) {
          return json({ ok: true });
        }
        const update = await request.json().catch(() => ({}));
        await bot.handleUpdate(store, settings.token, update, hostOf(request, env));
        return json({ ok: true });
      }

      // ── سابسکریپشن (عمومی، بدون نیاز به لاگین — کلاینت‌های vless صداش می‌زنن) ─
      if (path.startsWith("/sub/") && method === "GET") {
        const uuid = path.slice("/sub/".length);
        const store = getStore(env);
        const cfg = await store.getConfigByUuid(uuid);
        if (!cfg || cfg.enabled === false) {
          return new Response("not found", { status: 404 });
        }
        return buildSubscriptionResponse(cfg, hostOf(request, env));
      }

      // ── همه‌ی مسیرهای زیر نیاز به ادمین دارند ─────────────────────
      if (path.startsWith("/api/")) {
        if (!(await requireAdmin(request, env))) {
          return errorJson(401, "unauthorized");
        }
      }

      const store = getStore(env);
      const host = hostOf(request, env);

      if (path === "/api/test-clean-ip" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const ip = String(body.ip || "").trim();
        if (!ip) return errorJson(400, "آی‌پی وارد نشده است");

        const started = Date.now();
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 6000);
          let resp;
          try {
            // با resolveOverride، DNS این درخواست به‌جای دامنه‌ی مقصد، به
            // همین آی‌پی هدایت می‌شه، ولی هدر Host و SNI همچنان دامنه‌ی
            // خودِ ورکر می‌مونه — دقیقاً همون چیزی که کلاینت‌های vless موقع
            // استفاده از «آی‌پی تمیز» انجام می‌دن، پس نتیجه‌ی این تست واقعی
            // و قابل‌اتکاست.
            resp = await fetch(`https://${host}/api/health`, {
              signal: controller.signal,
              cf: { resolveOverride: ip },
            });
          } finally {
            clearTimeout(timer);
          }
          const ms = Date.now() - started;
          return json({ ip, ok: resp.ok, status: resp.status, ms });
        } catch (e) {
          return json({ ip, ok: false, error: e && e.message ? e.message : "خطا در اتصال", ms: Date.now() - started });
        }
      }

      const DEFAULT_PROXY_LIST_URL = "https://hoplimit.shop/proxy_vip/{country}.txt";

      if (path === "/api/proxy-list-url" && method === "GET") {
        const listUrl = (await store.getSetting("proxy_list_url")) || DEFAULT_PROXY_LIST_URL;
        return json({ url: listUrl });
      }

      if (path === "/api/proxy-list-url" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const listUrl = (body.url || "").trim();
        await store.setSetting("proxy_list_url", listUrl);
        return json({ ok: true });
      }

      // لیست پروکسی‌ها رو سمت سرور می‌گیره (نه از مرورگر ادمین) تا هم CORS
      // مشکل نشه و هم آدرس واقعی سرویس فقط پیش خودِ ورکر بمونه.
      // اگه آدرس ذخیره‌شده شامل {country} باشه، طبق کشورِ انتخابی جایگزین
      // می‌شه (دقیقاً مثل فایل‌های جدا به ازای هر کشور در پروژه‌ی نمونه).
      if (path === "/api/proxy-list" && method === "GET") {
        let listUrl = (await store.getSetting("proxy_list_url")) || DEFAULT_PROXY_LIST_URL;
        if (!listUrl) return errorJson(400, "اول آدرس لیست پروکسی رو در همین بخش تنظیم کن");
        const country = (url.searchParams.get("country") || "ALL").trim().toUpperCase();
        listUrl = listUrl.includes("{country}") ? listUrl.replace("{country}", country) : listUrl;
        let text;
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          let resp;
          try {
            resp = await fetch(listUrl, { signal: controller.signal });
          } finally {
            clearTimeout(timer);
          }
          if (!resp.ok) return errorJson(400, "دریافت لیست ناموفق بود (کد " + resp.status + ")");
          text = await resp.text();
        } catch (e) {
          return errorJson(400, "خطا در دریافت لیست: " + (e && e.message ? e.message : "نامشخص"));
        }
        const proxies = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith("#"))
          .slice(0, 500);
        return json({ proxies, country });
      }

      // ── لیست «آی‌پی تمیز» — دقیقاً فرمت ips.txt سورس نمونه: بلوک‌های جدا
      // با «----------»، هر بلوک یک خط «# نام‌گروه» + چند خط IP ─────────
      if (path === "/api/clean-ip-list-url" && method === "GET") {
        const listUrl = (await store.getSetting("clean_ip_list_url")) || DEFAULT_CLEAN_IP_LIST_URL;
        return json({ url: listUrl });
      }

      if (path === "/api/clean-ip-list-url" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const listUrl = (body.url || "").trim();
        await store.setSetting("clean_ip_list_url", listUrl);
        return json({ ok: true });
      }

      if (path === "/api/clean-ip-list" && method === "GET") {
        const listUrl = (await store.getSetting("clean_ip_list_url")) || DEFAULT_CLEAN_IP_LIST_URL;
        if (!listUrl) return errorJson(400, "اول آدرس لیست آی‌پی تمیز رو تنظیم کن");
        let text;
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          let resp;
          try {
            resp = await fetch(listUrl, { signal: controller.signal });
          } finally {
            clearTimeout(timer);
          }
          if (!resp.ok) return errorJson(400, "دریافت لیست ناموفق بود (کد " + resp.status + ")");
          text = await resp.text();
        } catch (e) {
          return errorJson(400, "خطا در دریافت لیست: " + (e && e.message ? e.message : "نامشخص"));
        }
        const operators = parseIpBlocks(text);
        return json({ operators });
      }

      if (path === "/api/configs" && method === "GET") {
        const configs = await store.listConfigs();
        const out = [];
        for (const c of configs) {
          const item = publicConfig(c, host);
          item.online = await store.onlineIpCount(c.id);
          out.push(item);
        }
        return json({ configs: out });
      }

      if (path === "/api/configs" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const name = (body.name || "").trim();
        if (!name) return errorJson(400, "نام کانفیگ الزامی است");

        const trafficLimitGb = parseFloat(body.traffic_limit_gb || 0);
        const expiresDays = parseInt(body.expires_days || 0, 10);

        const config = {
          id: await store.newId(),
          name,
          uuid: crypto.randomUUID(),
          enabled: true,
          created_at: Date.now() / 1000,
          expires_at: expiresDays ? Date.now() / 1000 + expiresDays * 86400 : null,
          traffic_limit_bytes: Math.trunc(trafficLimitGb * 1024 * 1024 * 1024),
          ip_limit: parseInt(body.ip_limit || 0, 10),
          fingerprint: body.fingerprint || "chrome",
          alpn: body.alpn || "http/1.1",
          port: parseInt(body.port || 443, 10),
          transport: ["ws", "xhttp"].includes(body.transport) ? body.transport : "ws",
          proxy: "",
          proxies: parseList(body.proxies || body.proxy),
          clean_ips: parseCleanIps(body.clean_ips),
          location: (body.location || "").trim().toUpperCase(),
          ip_operator: (body.ip_operator || "all").trim() || "all",
          ip_count: parseInt(body.ip_count || 20, 10),
          auto_rotate_ip: !!body.auto_rotate_ip,
          rotate_minutes: parseInt(body.rotate_minutes || 0, 10),
          last_rotate_time: Date.now(),
        };
        await store.saveConfig(config);
        return json(publicConfig(config, host));
      }

      const configIdMatch = path.match(/^\/api\/configs\/([^/]+)$/);
      if (configIdMatch && method === "PATCH") {
        const configId = configIdMatch[1];
        const config = await store.getConfig(configId);
        if (!config) return errorJson(404, "یافت نشد");

        const body = await request.json().catch(() => ({}));
        if ("enabled" in body) config.enabled = !!body.enabled;
        if ("name" in body && body.name.trim()) config.name = body.name.trim();
        if ("traffic_limit_gb" in body) {
          config.traffic_limit_bytes = Math.trunc(parseFloat(body.traffic_limit_gb) * 1024 * 1024 * 1024);
        }
        if ("ip_limit" in body) config.ip_limit = parseInt(body.ip_limit, 10);
        if ("fingerprint" in body) config.fingerprint = body.fingerprint;
        if ("alpn" in body) config.alpn = body.alpn;
        if ("port" in body) config.port = parseInt(body.port, 10);
        if ("transport" in body && ["ws", "xhttp"].includes(body.transport)) config.transport = body.transport;
        if ("proxies" in body || "proxy" in body) config.proxies = parseList(body.proxies || body.proxy);
        if ("clean_ips" in body) {
          config.clean_ips = parseCleanIps(body.clean_ips);
          config.last_rotate_time = Date.now(); // تازه‌سازی دستی = مبدأ جدید برای چرخش خودکار بعدی
        }
        if ("location" in body) config.location = (body.location || "").trim().toUpperCase();
        if ("ip_operator" in body) config.ip_operator = (body.ip_operator || "all").trim() || "all";
        if ("ip_count" in body) config.ip_count = parseInt(body.ip_count || 20, 10);
        if ("auto_rotate_ip" in body) config.auto_rotate_ip = !!body.auto_rotate_ip;
        if ("rotate_minutes" in body) config.rotate_minutes = parseInt(body.rotate_minutes || 0, 10);
        await store.saveConfig(config);
        if (body.reset_usage) {
          await store.resetUsage(configId);
          config.used_bytes = 0;
        }
        const fresh = await store.getConfig(configId);
        return json(publicConfig(fresh, host));
      }

      if (configIdMatch && method === "DELETE") {
        await store.deleteConfig(configIdMatch[1]);
        return json({ ok: true });
      }

      if (path === "/api/stats" && method === "GET") {
        const configs = await store.listConfigs();
        let totalOnline = 0;
        for (const c of configs) totalOnline += await store.onlineIpCount(c.id);
        const series = await store.getTrafficSeries(24);
        const totalUsed = configs.reduce((sum, c) => sum + (c.used_bytes || 0), 0);
        return json({
          config_count: configs.length,
          online: totalOnline,
          total_used_bytes: totalUsed,
          traffic_series: series,
          backend: "durable-object",
        });
      }

      if (path === "/api/logs" && method === "GET") {
        const configId = url.searchParams.get("config_id") || null;
        const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10), 300);
        const logs = await store.getLogs(configId, limit);
        return json({ logs });
      }

      if (path === "/api/bot/settings" && method === "GET") {
        const settings = await store.getBotSettings();
        const admins = await store.listBotAdmins();
        const members = await store.listBotMembers();
        const token = settings.token;
        const masked = token.length > 10 ? `${token.slice(0, 6)}…${token.slice(-4)}` : token ? "•••" : "";
        return json({
          enabled: settings.enabled,
          token_set: !!token,
          token_masked: masked,
          webhook_url: settings.secret ? botWebhookUrl(host, settings.secret) : null,
          admins,
          member_count: members.length,
        });
      }

      if (path === "/api/bot/settings" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const current = await store.getBotSettings();
        const token = (body.token || "").trim() || current.token;
        const enabled = "enabled" in body ? !!body.enabled : current.enabled;

        if (!token) return errorJson(400, "توکن ربات را وارد کنید");

        const secret = await bot.makeSecret(token);
        await store.saveBotSettings(token, enabled, secret);

        const webhookUrl = botWebhookUrl(host, secret);
        if (enabled) {
          const result = await bot.setWebhook(token, webhookUrl, secret);
          if (!result.ok) {
            return errorJson(400, `خطا در تنظیم Webhook: ${result.description || "نامشخص"}`);
          }
        } else {
          await bot.deleteWebhook(token);
        }
        return json({ ok: true, webhook_url: enabled ? webhookUrl : null });
      }

      if (path === "/api/bot/members" && method === "GET") {
        return json({ members: await store.listBotMembers() });
      }

      if (path === "/api/bot/admins" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const tgId = String(body.id || "").trim();
        if (!/^\d+$/.test(tgId)) return errorJson(400, "آی‌دی عددی تلگرام را وارد کنید");
        await store.addBotAdmin(tgId, "panel");
        return json({ ok: true });
      }

      const botAdminMatch = path.match(/^\/api\/bot\/admins\/([^/]+)$/);
      if (botAdminMatch && method === "DELETE") {
        await store.removeBotAdmin(botAdminMatch[1]);
        return json({ ok: true });
      }

      if (path === "/api/backup" && method === "GET") {
        const data = await store.exportAll();
        const filename = `chop-backup-${Math.floor(Date.now() / 1000)}.json`;
        return json(data, { headers: { "Content-Disposition": `attachment; filename="${filename}"` } });
      }

      if (path === "/api/backup/restore" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const backupData = body.backup;
        const mode = body.mode || "replace";
        if (!["replace", "merge"].includes(mode)) return errorJson(400, "mode باید replace یا merge باشد");
        if (!backupData || typeof backupData !== "object") return errorJson(400, "فایل بکاپ معتبر نیست");

        let counters;
        try {
          counters = await store.importAll(backupData, mode);
        } catch (e) {
          return errorJson(400, e.message || "فایل بکاپ معتبر نیست");
        }

        const settings = await store.getBotSettings();
        let webhookUrl = null;
        if (settings.enabled && settings.token) {
          webhookUrl = botWebhookUrl(host, settings.secret);
          const result = await bot.setWebhook(settings.token, webhookUrl, settings.secret);
          if (!result.ok) webhookUrl = null;
        }
        return json({ ok: true, counters, webhook_url: webhookUrl });
      }

      return new Response("Not found", { status: 404 });
    } catch (err) {
      return errorJson(500, err && err.message ? err.message : "internal error");
    }
  },
};
