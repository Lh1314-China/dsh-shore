/**
 * 多通道通知扇出：Web Push / Bark / Telegram。
 * - 每个通道彼此隔离：一个失败/抛错不挡其它；notify() 永不抛。
 * - 日志绝不打印任何 secret（barkKey / telegramBotToken / 完整 Telegram URL）。
 * - 配置为空 = 该通道关闭（默认全部关闭，除已订阅的 Web Push）。
 */

const DEFAULT_BARK_URL = 'https://api.day.app/push';

function trimStr(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function timeoutSignal(ms) {
  try { return AbortSignal.timeout(ms); } catch { return undefined; }
}

export function createNotifier({ cfg = {}, log = { info() {}, debug() {}, error() {} }, fetchImpl = globalThis.fetch, push = null } = {}) {
  const barkKey = trimStr(cfg.barkKey);
  const barkUrl = trimStr(cfg.barkPushUrl) || DEFAULT_BARK_URL;
  const telegramToken = trimStr(cfg.telegramBotToken);
  const telegramChatId = trimStr(cfg.telegramChatId);

  function webpushEnabled() {
    return Boolean(push && typeof push.hasSubscriptions === 'function' && push.hasSubscriptions());
  }
  function barkEnabled() { return Boolean(barkKey); }
  function telegramEnabled() { return Boolean(telegramToken && telegramChatId); }

  function hasAnyChannel() {
    return webpushEnabled() || barkEnabled() || telegramEnabled();
  }

  function status() {
    let subscriptions = 0;
    try { subscriptions = push && typeof push.list === 'function' ? push.list().length : 0; } catch { subscriptions = 0; }
    return {
      ok: true,
      channels: {
        webpush: { subscriptions },
        bark: { enabled: barkEnabled() },
        telegram: { enabled: telegramEnabled() },
      },
    };
  }

  async function sendWebpush(payload) {
    if (!webpushEnabled()) return { ok: false, disabled: true };
    if (typeof push.notify !== 'function') return { ok: false, error: 'webpush_unavailable' };
    try {
      const r = await push.notify(payload);
      return { ...(r || {}), ok: r ? r.ok !== false : true };
    } catch {
      return { ok: false, error: 'webpush_error' };
    }
  }

  async function sendBark({ title, body }) {
    if (!barkEnabled()) return { ok: false, disabled: true };
    if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch_unavailable' };
    try {
      const res = await fetchImpl(barkUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ device_key: barkKey, title, body, group: 'shore' }),
        signal: timeoutSignal(8000),
      });
      const status = Number(res?.status) || 0;
      const ok = status >= 200 && status < 300;
      if (!ok) log.info?.(`bark 发送失败 status=${status}`);
      return { ok, status };
    } catch (err) {
      log.info?.(`bark 发送异常：${String(err?.name || err?.code || 'error')}`);
      return { ok: false, error: 'bark_error' };
    }
  }

  async function sendTelegram({ title, body }) {
    if (!telegramEnabled()) return { ok: false, disabled: true };
    if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch_unavailable' };
    const url = `https://api.telegram.org/bot${telegramToken}/sendMessage`;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: telegramChatId,
          text: `${title}\n${body}`,
          disable_web_page_preview: true,
        }),
        signal: timeoutSignal(10000),
      });
      const status = Number(res?.status) || 0;
      const ok = status >= 200 && status < 300;
      if (!ok) log.info?.(`telegram 发送失败 status=${status}`); // 绝不打印 URL / token
      return { ok, status };
    } catch (err) {
      log.info?.(`telegram 发送异常：${String(err?.name || err?.code || 'error')}`);
      return { ok: false, error: 'telegram_error' };
    }
  }

  async function notify(input = {}) {
    const title = String(input?.title ?? '').slice(0, 200);
    const body = String(input?.body ?? '').slice(0, 2000);
    const tag = String(input?.tag ?? 'shore').slice(0, 100);
    const url = typeof input?.url === 'string' ? input.url : '';
    const payload = url ? { title, body, tag, url } : { title, body, tag };
    const [webpush, bark, telegram] = await Promise.all([
      sendWebpush(payload).catch(() => ({ ok: false, error: 'webpush_error' })),
      sendBark({ title, body, tag }).catch(() => ({ ok: false, error: 'bark_error' })),
      sendTelegram({ title, body, tag }).catch(() => ({ ok: false, error: 'telegram_error' })),
    ]);
    return { ok: true, channels: { webpush, bark, telegram } };
  }

  return { hasAnyChannel, notify, status };
}

export { DEFAULT_BARK_URL };
