/**
 * 浏览器 Console 一次性片段 — 粘贴到 https://agent.tongji.edu.cn 的 F12 Console
 *
 * 步骤:
 *   1. F12 → Console
 *   2. 粘贴下面 === START === 到 === END === 之间的所有代码
 *   3. 回车。看到 [HOOK] installed 后,在 UI 里:
 *        - 找一个参数设置入口(温度滑块/设置按钮)
 *        - 改任意一个参数(温度/最大长度/top_p 等)
 *        - 或者: 直接在 chat 框发一条消息
 *   4. 在 UI 里改完参数后,看 Console 输出
 *   5. 把整段 [CAPTURE] 输出的 JSON 复制发给我
 *
 * 行为:
 *   - 拦截 fetch / XHR / EventSource
 *   - 只记录 aigw 相关请求,其他全部放行
 *   - 抓完整 body 和 response,自动下载到 capture-aigw-<时间戳>.json
 *   - 不会影响页面正常使用
 */
(() => {
  if (window.__aigwHookInstalled) {
    console.warn('[HOOK] 已安装。刷新页面后再粘贴。');
    return;
  }
  window.__aigwHookInstalled = true;

  const PATTERN = /\/api\/(?:bypass\/)?aigw/;
  const dump = {
    capturedAt: new Date().toISOString(),
    pageUrl: location.href,
    primaryRequests: [],
    finished: false,
  };

  function shortHash(s) {
    if (!s) return '';
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    return 'h:' + (h >>> 0).toString(16).padStart(8, '0') + ':len' + s.length;
  }
  function redactHeaders(h) {
    const out = {};
    for (const [k, v] of Object.entries(h || {})) {
      out[k] = /csrf|token|cookie|auth/i.test(k) ? shortHash(String(v)) : v;
    }
    return out;
  }

  function logReq(n, req, action) {
    console.log(
      '%c[CAPTURE #' + n + ']%c ' + action + ' → recording',
      'color:#0a0;font-weight:700', 'color:#333',
      '\n  url:', req.fullUrl,
      '\n  body:', req.requestBody
    );
  }

  // ============ fetch hook ============
  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    init = init || {};
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const isAigw = PATTERN.test(url);
    if (!isAigw) return origFetch.apply(this, arguments);

    let bodyText = init.body;
    if (bodyText instanceof Blob) try { bodyText = await bodyText.text(); } catch {}
    if (bodyText instanceof ArrayBuffer) try { bodyText = new TextDecoder().decode(bodyText); } catch {}

    const req = {
      transport: 'fetch',
      method: init.method || (input && input.method) || 'POST',
      fullUrl: url,
      queryAction: (() => { try { return new URL(url, location.origin).searchParams.get('Action'); } catch { return null; } })(),
      requestHeaders: redactHeaders(Object.fromEntries(new Headers(init.headers || (input && input.headers) || {}).entries())),
      requestBody: (() => { try { return typeof bodyText === 'string' ? JSON.parse(bodyText) : bodyText; } catch { return bodyText; } })(),
      requestBodyRaw: typeof bodyText === 'string' ? bodyText.slice(0, 4000) : null,
      capturedAt: new Date().toISOString(),
    };

    const res = await origFetch.apply(this, arguments);
    req.responseStatus = res.status;

    // Tee response (跟原 capture-tongji.js 同样手法)
    if (res.body && typeof res.body.tee === 'function') {
      const [a, b] = res.body.tee();
      (async () => {
        try {
          const r = a.getReader();
          const dec = new TextDecoder();
          let buf = '', raw = '';
          while (true) {
            const { value, done } = await r.read();
            if (done) break;
            const chunk = dec.decode(value, { stream: true });
            raw += chunk; buf += chunk;
            let idx;
            while ((idx = buf.indexOf('\n\n')) !== -1) {
              const frame = buf.slice(0, idx);
              if (frame.trim()) req.sseFrames = (req.sseFrames || []).concat(frame);
              buf = buf.slice(idx + 2);
            }
          }
          if (buf.trim()) req.sseFrames = (req.sseFrames || []).concat(buf);
          req.rawBodySample = raw.slice(0, 6000);
        } catch (e) { req.notes = 'stream-error: ' + e.message; }
        req.timingMs = Date.now() - req._t0;
        dump.primaryRequests.push(req);
        logReq(dump.primaryRequests.length, req, req.queryAction || '?');
      })();
      req._t0 = Date.now();
      return new Response(b, { status: res.status, statusText: res.statusText, headers: res.headers });
    } else {
      try { req.rawBodySample = (await res.clone().text()).slice(0, 6000); } catch (e) { req.notes = 'clone-error: ' + e.message; }
      req.timingMs = Date.now() - req._t0;
      req._t0 = Date.now();
      dump.primaryRequests.push(req);
      logReq(dump.primaryRequests.length, req, req.queryAction || '?');
      return res;
    }
  };

  // ============ XHR hook (axios fallback) ============
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this._cap = { method, url, headers: {} };
    return origOpen.apply(this, arguments);
  };
  const origSHR = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (this._cap) this._cap.headers[k] = v;
    return origSHR.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const url = this._cap?.url || '';
    const isAigw = PATTERN.test(url);
    if (this._cap && isAigw) {
      const t0 = Date.now();
      const req = {
        transport: 'xhr',
        method: this._cap.method,
        fullUrl: url,
        queryAction: (() => { try { return new URL(url, location.origin).searchParams.get('Action'); } catch { return null; } })(),
        requestHeaders: redactHeaders(this._cap.headers),
        requestBody: (() => { try { return typeof body === 'string' ? JSON.parse(body) : body; } catch { return body; } })(),
        requestBodyRaw: typeof body === 'string' ? body.slice(0, 4000) : null,
        capturedAt: new Date().toISOString(),
      };
      this.addEventListener('loadend', () => {
        req.responseStatus = this.status;
        req.rawBodySample = (this.responseText || '').slice(0, 6000);
        const ct = (this.getResponseHeader('content-type') || '').toLowerCase();
        if (ct.includes('event-stream') || ct.includes('ndjson')) {
          req.sseFrames = (this.responseText || '').split('\n\n').filter(Boolean).slice(0, 50);
        }
        req.timingMs = Date.now() - t0;
        dump.primaryRequests.push(req);
        logReq(dump.primaryRequests.length, req, req.queryAction || '?');
      });
    }
    return origSend.apply(this, arguments);
  };

  // ============ finalize + download ============
  function finalize() {
    if (dump.finished) return;
    dump.finished = true;
    dump.endedAt = new Date().toISOString();
    const actions = [...new Set(dump.primaryRequests.map(r => r.queryAction).filter(Boolean))];
    dump.summary = {
      totalRequests: dump.primaryRequests.length,
      actionsObserved: actions,
      hasUpdateModelUserSettings: actions.some(a => /UpdateModelUserSettings|UserSettings|Settings/i.test(a)),
    };
    console.log(
      '%c[CAPTURE DONE]%c ' + dump.primaryRequests.length + ' requests',
      'color:#06c;font-weight:700;font-size:14px', 'color:#333',
      '\n  actions:', JSON.stringify(actions),
      '\n  hasUpdateModelUserSettings:', dump.summary.hasUpdateModelUserSettings
    );
    try {
      const blob = new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'capture-aigw-' + Date.now() + '.json';
      document.body.appendChild(a); a.click(); a.remove();
      console.log('%c[CAPTURE]%c auto-downloaded → ' + a.download, 'color:#0a0;font-weight:700', 'color:#333');
    } catch (e) {
      console.log('[CAPTURE] download failed, dumping to console:', e.message);
      console.log(JSON.stringify(dump, null, 2));
    }
    console.log(
      '%c─── 把下载到的 JSON 发给我(或把 [CAPTURE] 块整段贴出来) ───',
      'color:#06c;font-weight:700;font-size:14px'
    );
  }

  // 静默 30s 自动 finalize,或按 F12 之外你可以调 window.__aigwHookFinalize() 强制保存
  let timer = setTimeout(finalize, 30000);
  window.__aigwHookFinalize = () => { clearTimeout(timer); finalize(); };

  console.log(
    '%c[HOOK]%c aigw 抓包已安装。\n  - 改参数后看 [CAPTURE] 输出\n  - 30s 静默后自动保存,或调 window.__aigwHookFinalize() 立即保存',
    'color:#0a0;font-weight:700;font-size:14px', 'color:#333'
  );
})();
