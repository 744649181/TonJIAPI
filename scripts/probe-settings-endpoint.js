/**
 * scripts/probe-settings-endpoint.js
 * ─────────────────────────────────────────────────────────────────────────
 * 聚焦探针:测试 Action=UpdateModelUserSettings (以及可能的 read 端点)。
 *
 * 已知:
 *  - x-csrf-token cookie 在 profile 里没有 (消失)
 *  - localStorage 'FakeToken' (vlen=36) 几乎肯定是 csrf
 *  - 上一轮发现 Action=UpdateModelUserSettings 是平台设置参数的入口
 *
 * 不发 page.goto (避免 Playwright Firefox pageerror 崩溃),直接用
 * context.request 走浏览器网络栈。
 *
 * 测什么:
 *  1. 候选 READ 端点 (看平台是否暴露当前 settings):
 *     - GetModelUserSettings / ListModelUserSettings / GetModelConfig
 *  2. 候选 WRITE 端点 (UpdateModelUserSettings),多种 body 形式:
 *     - 顶层: {Temperature, TopP, MaxTokens}
 *     - GenerationConfig 包裹
 *     - Parameters 包裹
 *     - ModelConfig 包裹
 *  3. 每次 update 后立即 Chat,看输出是否被影响 (effectiveness check)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const TARGET_ORIGIN = 'https://agent.tongji.edu.cn';
const WORKSPACE_ID = 'personal-13048';
const API_QUERY = 'Version=2023-08-01&Region=cn-north-1';
const DEFAULT_MODEL_FALLBACK_ID = 'd7nld86ju5g84vm5njf0';

const results = [];

// ─── 启动浏览器 (复用 probe-tongji-params.js 的方式) ──────────────────
const { initBrowserBase } = await import(pathToFileURL(path.join(ROOT, 'src/backend/engine/launcher.js')).href);
const userDataDir = path.join(ROOT, 'data/camoufoxUserData_tongji');
console.log(`[probe-settings] 启动浏览器, userDataDir=${userDataDir}`);
const { context, page } = await initBrowserBase(
    { browser: { headless: false, humanizeCursor: false, fission: true, cssInject: { animation: false, filter: false, font: false }, path: '' } },
    { userDataDir, instanceName: `probe-settings-${Date.now()}`, proxyConfig: null }
);
console.log('[probe-settings] 浏览器已启动');

// ─── 关键: 抑制 pageerror 避免 Playwright 内部崩溃 ──────────────────
// 实测:不挂这个 handler, 目标页 JS 错误会让 Playwright 内部抛
//   TypeError: Cannot read properties of undefined (reading 'url')
//   at FFBrowserContext.<anonymous> (coreBundle.js:49624:39)
// 挂上空 handler 后 0 pageerror,正常完成。
let pageErrorCount = 0;
page.on('pageerror', () => { pageErrorCount++; });
page.on('crash', () => console.log('  [page CRASH]'));

// ─── 关键: navigate 到根 URL 让页面 JS 设上 x-csrf-token cookie ──
console.log(`[probe-settings] 导航到根 URL warmup (拿 csrf cookie)...`);
await page.goto('https://agent.tongji.edu.cn/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
console.log(`[probe-settings] warmup OK, pageError=${pageErrorCount}`);

// ─── 拿 csrf (从 localStorage 读 FakeToken) ──────────────────────────
async function getCsrf() {
    // 1) 尝试 cookie (旧路径)
    try {
        const cookies = await context.cookies(TARGET_ORIGIN);
        const c = cookies.find(c => c.name === 'x-csrf-token');
        if (c?.value) return { csrf: decodeURIComponent(c.value), source: 'cookie:x-csrf-token' };
    } catch {}
    // 2) 尝试 storageState (兜底,覆盖 storage 默认不暴露给 context.cookies 的情况)
    try {
        const state = await context.storageState();
        const c = (state.cookies || []).find(c => c.name === 'x-csrf-token');
        if (c?.value) return { csrf: decodeURIComponent(c.value), source: 'storageState' };
    } catch {}
    // 3) 从 localStorage FakeToken 读 (本次会话中 webapp 的 storage data.sqlite 路径,
    //    启动时已经随 userData 一起加载)。注意:FakeToken 在 sqlite 里存为 BLOB/Buffer,
    //    必须 .toString('utf8') 才能当字符串用。
    try {
        const dbPath = path.join(userDataDir, 'storage', 'default', 'https+++agent.tongji.edu.cn', 'ls', 'data.sqlite');
        if (fs.existsSync(dbPath)) {
            const Database = (await import('better-sqlite3')).default;
            const db = new Database(dbPath, { readonly: true, fileMustExist: true });
            const row = db.prepare("SELECT value FROM data WHERE key='FakeToken' LIMIT 1").get();
            db.close();
            if (row?.value) {
                const v = Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value);
                if (v) return { csrf: v, source: 'localStorage:FakeToken' };
            }
        }
    } catch (e) {
        console.warn('[probe-settings] localStorage 读 FakeToken 失败:', e.message);
    }
    return { csrf: '', source: 'none' };
}

// ─── aigwCall ───────────────────────────────────────────────────────
async function aigwCall(action, body, { timeoutMs = 30_000 } = {}) {
    const url = `${TARGET_ORIGIN}/api/aigw?Action=${action}&${API_QUERY}`;
    const { csrf, source } = await getCsrf();
    try {
        const res = await context.request.post(url, {
            headers: {
                'Content-Type': 'application/json',
                'x-csrf-token': csrf,
                'x-top-region': 'cn-north-1',
                'accept-language': 'zh',
            },
            data: JSON.stringify(body),
            timeout: timeoutMs,
        });
        const buf = await res.body().catch(() => Buffer.alloc(0));
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return { ok: res.ok(), status: res.status(), text: text.slice(0, 4000), json, csrfSource: source };
    } catch (e) {
        return { ok: false, status: 0, text: '', json: null, error: e.message, csrfSource: source };
    }
}

// ─── Phase 1: discoverModels 拿 serviceId ────────────────────────────
let serviceId = DEFAULT_MODEL_FALLBACK_ID;
let modelName = 'DeepSeek-V4-Pro';
const lr = await aigwCall('ListModelByWorkspaceGrant', {
    WorkspaceID: WORKSPACE_ID,
    Filter: { IsPublished: true, IsGranted: true, ExcludeWorkspaceID: WORKSPACE_ID, Type: 'text-generation' },
    ListOpt: { Sort: [{ SortField: 'created_at', SortOrder: 'desc' }] },
    PageSize: 50, PageNumber: 1,
});
console.log(`[probe-settings] ListModelByWorkspaceGrant: status=${lr.status}, csrfSource=${lr.csrfSource}`);
if (lr.ok && lr.json?.Result?.Items?.length) {
    const it = lr.json.Result.Items[0];
    serviceId = it.ID || serviceId;
    modelName = it.ModelName || it.Name || modelName;
    console.log(`[probe-settings] 选用模型: ${modelName} (${serviceId})`);
} else {
    console.log(`[probe-settings] ListModels 失败,使用 fallback. body=${lr.text?.slice(0,200)}`);
}

// ─── Phase 2: 测试 READ 端点 (找当前 settings) ───────────────────────
console.log('\n=== Phase 2: 候选 READ 端点 ===');
const readCandidates = [
    'GetModelUserSettings',
    'ListModelUserSettings',
    'GetModelConfig',
    'GetUserSettings',
    'GetSessionConfig',
    'ListModelConfig',
];
for (const action of readCandidates) {
    const r = await aigwCall(action, { WorkspaceID: WORKSPACE_ID, ModelServiceID: serviceId, SessionID: 'test' });
    const verdict = r.status === 200 ? 'EXISTS' : r.status === 404 ? 'NOT_FOUND' : r.status === 400 ? 'BAD_REQ' : r.status === 403 ? 'CSRF_REJ' : `HTTP_${r.status}`;
    console.log(`  ${action.padEnd(28)} → ${verdict.padEnd(12)} | ${r.text?.slice(0,120) || r.error || ''}`);
    results.push({ phase: 'read', action, status: r.status, verdict, body: r.text?.slice(0, 400) });
}

// ─── Phase 3: 测试 UPDATE 端点 (多种 body 形式) ──────────────────────
console.log('\n=== Phase 3: UpdateModelUserSettings 多种 body 形式 ===');

const baseUpdateBody = {
    WorkspaceID: WORKSPACE_ID,
    ModelServiceID: serviceId,
    SessionID: 'probe-test',  // 占位,看看要不要
};

const updateShapes = [
    { id: 'flat_minimal', label: 'flat (Temperature, TopP, MaxTokens)', body: { ...baseUpdateBody, Temperature: 0, TopP: 0.5, MaxTokens: 50 } },
    { id: 'flat_snake', label: 'flat snake_case', body: { ...baseUpdateBody, temperature: 0, top_p: 0.5, max_tokens: 50 } },
    { id: 'gen_config', label: 'GenerationConfig 包裹', body: { ...baseUpdateBody, GenerationConfig: { Temperature: 0, TopP: 0.5, MaxTokens: 50 } } },
    { id: 'parameters', label: 'Parameters 包裹', body: { ...baseUpdateBody, Parameters: { Temperature: 0, TopP: 0.5, MaxTokens: 50 } } },
    { id: 'model_config', label: 'ModelConfig 包裹', body: { ...baseUpdateBody, ModelConfig: { Temperature: 0, TopP: 0.5, MaxTokens: 50 } } },
    { id: 'config', label: 'Config 包裹', body: { ...baseUpdateBody, Config: { Temperature: 0, TopP: 0.5, MaxTokens: 50 } } },
    { id: 'settings', label: 'Settings 包裹', body: { ...baseUpdateBody, Settings: { Temperature: 0, TopP: 0.5, MaxTokens: 50 } } },
    { id: 'nested_inference', label: 'InferenceConfig 包裹', body: { ...baseUpdateBody, InferenceConfig: { Temperature: 0, TopP: 0.5, MaxTokens: 50 } } },
];

for (const shape of updateShapes) {
    const r = await aigwCall('UpdateModelUserSettings', shape.body);
    const verdict = r.status === 200 ? 'ACCEPTED' : r.status === 400 ? 'BAD_REQ' : r.status === 404 ? 'NOT_FOUND' : r.status === 403 ? 'CSRF_REJ' : `HTTP_${r.status}`;
    console.log(`  ${shape.id.padEnd(20)} ${shape.label.padEnd(35)} → ${verdict.padEnd(12)} | ${r.text?.slice(0, 120) || r.error || ''}`);
    results.push({ phase: 'update', shape: shape.id, label: shape.label, status: r.status, verdict, body: r.text?.slice(0, 400) });
}

// ─── Phase 4: 在 ACCEPTED 的 shape 之后,跑 Chat 看效果 ──────────────
console.log('\n=== Phase 4: 验证生效 (update 后 Chat 看输出差异) ===');

// 先建一个会话 (走 CreateConversation, 跟 tongji.js 一样)
const cr = await aigwCall('CreateConversation', {
    ConversationName: `probe-settings-${Date.now()}`,
    WorkspaceID: WORKSPACE_ID,
    Models: [{ ModelServiceID: serviceId, ModelName: modelName, PublishSourceType: 'external' }],
});
if (!cr.ok || !cr.json?.Result?.ConversationInfo) {
    console.log(`  CreateConversation 失败: status=${cr.status} body=${cr.text?.slice(0, 200)}`);
    console.log('\n  ⚠️ Phase 4 跳过 (没有 sessionId)');
} else {
    const conv = cr.json.Result.ConversationInfo;
    const sessionId = conv.ProjectList?.[0]?.SessionID;
    const convId = conv.ConversationID;
    console.log(`  conv=${convId} session=${sessionId}`);

    // 4a. 先跑基线 (低温度 + 不限 max tokens + 一致 prompt)
    const baselinePrompt = '列举 6 个含"风"字的成语,每行一个,只输出成语不要解释。';
    const baselineBody = { SessionID: sessionId, MessageID: 'baseline', WorkspaceID: WORKSPACE_ID };
    const baselineR = await aigwCall('BatchCreateMessages', {
        WorkspaceID: WORKSPACE_ID, ConversationID: convId,
        MessageList: [{ SessionID: sessionId, Content: baselinePrompt, ContentType: 'text' }],
    });
    if (baselineR.ok) {
        const mid = baselineR.json?.Result?.MessageList?.filter(m => m.AuthorRole === 2)?.slice(-1)[0]?.MessageID;
        if (mid) {
            const url = `${TARGET_ORIGIN}/api/bypass/aigw?Action=Chat&${API_QUERY}`;
            const { csrf } = await getCsrf();
            const res = await context.request.post(url, {
                headers: { 'Accept': 'text/event-stream', 'Content-Type': 'application/json', 'x-csrf-token': csrf, 'x-top-region': 'cn-north-1', 'accept-language': 'zh' },
                data: JSON.stringify({ ...baselineBody, MessageID: mid }),
                timeout: 60_000,
            });
            const txt = (await res.body().catch(() => Buffer.alloc(0))).toString('utf8');
            const len = txt.split('\n\n').filter(f => f.includes('content')).join('').length;
            console.log(`  baseline Chat: status=${res.status()}, body_chars=${len}`);
            results.push({ phase: 'chat_baseline', status: res.status(), bodyLen: len, sample: txt.slice(0, 800) });
        }
    }

    // 4b. 尝试 UpdateModelUserSettings (用 ACCEPTED 的 shape,通常是 flat 第一个),然后跑同一个 prompt
    const updBody = { ...baseUpdateBody, Temperature: 0, TopP: 0.1, MaxTokens: 10 };
    const updR = await aigwCall('UpdateModelUserSettings', updBody);
    console.log(`  UpdateModelUserSettings(flat): status=${updR.status}`);
    results.push({ phase: 'update_before_chat', status: updR.status, body: updR.text?.slice(0, 400) });

    if (updR.ok) {
        const br = await aigwCall('BatchCreateMessages', {
            WorkspaceID: WORKSPACE_ID, ConversationID: convId,
            MessageList: [{ SessionID: sessionId, Content: baselinePrompt, ContentType: 'text' }],
        });
        if (br.ok) {
            const mid = br.json?.Result?.MessageList?.filter(m => m.AuthorRole === 2)?.slice(-1)[0]?.MessageID;
            if (mid) {
                const url = `${TARGET_ORIGIN}/api/bypass/aigw?Action=Chat&${API_QUERY}`;
                const { csrf } = await getCsrf();
                const res = await context.request.post(url, {
                    headers: { 'Accept': 'text/event-stream', 'Content-Type': 'application/json', 'x-csrf-token': csrf, 'x-top-region': 'cn-north-1', 'accept-language': 'zh' },
                    data: JSON.stringify({ SessionID: sessionId, MessageID: mid, WorkspaceID: WORKSPACE_ID }),
                    timeout: 60_000,
                });
                const txt = (await res.body().catch(() => Buffer.alloc(0))).toString('utf8');
                const len = txt.split('\n\n').filter(f => f.includes('content')).join('').length;
                console.log(`  after-update Chat: status=${res.status()}, body_chars=${len}`);
                results.push({ phase: 'chat_after_update', status: res.status(), bodyLen: len, sample: txt.slice(0, 800) });
            }
        }
    }
}

// ─── 写结果 ──────────────────────────────────────────────────────────
const outFile = path.join(ROOT, 'data', 'logs', 'probe-settings-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
fs.writeFileSync(outFile, JSON.stringify({
    runAt: new Date().toISOString(),
    model: { name: modelName, serviceId },
    results,
}, null, 2));
console.log(`\n[probe-settings] 结果写入 ${outFile}`);

await context.close();
console.log('[probe-settings] 完成');
