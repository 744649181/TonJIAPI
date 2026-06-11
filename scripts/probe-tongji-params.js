/**
 * scripts/probe-tongji-params.js
 * ─────────────────────────────────────────────────────────────────────────
 * 探针:确定 hiagent Action=Chat body 上 OpenAI 风格参数的有效性。
 *
 * 核心问题:tongji.js:225 硬编码 body = { SessionID, MessageID, WorkspaceID }。
 *   本脚本绕过该硬编码,在 page.evaluate 内直接 fetch aigw Chat endpoint,
 *   把探针 params 注入到 body,观察后端行为(接受/忽略/拒绝)。
 *
 * 用法:
 *   # 预检:验证 node_modules / camoufox / userData 存在
 *   node scripts/probe-tongji-params.js --probe=PREFLIGHT
 *   # 跑全量 (约 8-15 分钟,26 个探针)
 *   node scripts/probe-tongji-params.js --probe=ALL
 *
 * ⚠️ 前置:profile 必须有有效 SSO 状态(包含 x-csrf-token cookie)。
 *   x-csrf-token 由 agent.tongji.edu.cn 页面 JS 动态 set,不在 cookies.sqlite 里。
 *   首次使用前必须先: login.bat → 浏览器完成 SSO → 再跑探针。
 *   过期 profile 跑探针会得到: 403 EBADCSRFTOKEN("invalid csrf token")。
 *   # 跑单探针
 *   node scripts/probe-tongji-params.js --probe=T1_flat_t0
 *   # 跑一组
 *   node scripts/probe-tongji-params.js --probe=T1_flat_t0,T2_flat_t1,BL_START
 *   # --quick 模式:只跑 flat placement(跳过 nested/wrapper)
 *   node scripts/probe-tongji-params.js --probe=ALL --quick
 *
 * 探针设计要点(参见 critique refinedProbes):
 *   - 高方差 prompt(列举/创意)用于温度/seed 探测,避免 A-prompt 方差过低导致
 *     温度差异不可观测
 *   - BL_START + BL_END 漂移检测;同 conv 内重复用于缓存探测(CONV_REUSE)
 *   - GenerationConfig/Parameters/InferenceConfig 包装形式枚举(Volcengine 风格)
 *   - penalty 双向对照(±2.0)+ 罕见 stop token 避免全角归一化混淆
 *   - model 字段未知模型名 → 探测是否被校验
 *   - I1/I2/N1/K1 等 OpenAI 风格字段(response_format/tools/n/model)独立探测
 *
 * 输出:
 *   stdout:每个探针一行(id | param 摘要 | http status | 字符数 | ms | placement)
 *   文件: data/logs/probe-<ISO>.json — 全量请求/响应 + 分类判定
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

// ─── 1) 预检 ────────────────────────────────────────────────────────────
function preflight() {
    const errs = [];
    if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
        errs.push('node_modules 缺失 — 请先 npm install');
    }
    if (!fs.existsSync(path.join(ROOT, 'data/camoufoxUserData_tongji'))) {
        errs.push('data/camoufoxUserData_tongji 缺失 — 请先 npm start -- -login=tongji 完成登录');
    }
    // camoufox-js 是项目依赖(package.json dependencies.camoufox-js@^0.8.3)
    // postinstall.js 会把 patches/*.patched.js 拷到 node_modules/camoufox-js/dist/ 覆盖对应文件
    const camoufoxPkg = path.join(ROOT, 'node_modules', 'camoufox-js');
    const camoufoxDist = path.join(camoufoxPkg, 'dist');
    if (!fs.existsSync(camoufoxPkg)) {
        errs.push('camoufox-js 模块缺失 — node_modules/camoufox-js/ 找不到,请先 npm install');
    } else if (!fs.existsSync(path.join(camoufoxDist, 'locale.js'))) {
        errs.push('camoufox-js 补丁未应用 — dist/locale.js 缺失,请运行: npm run postinstall');
    }
    // 浏览器可执行文件 + userdata 目录(与 src/server/preflight.js 同样的检查面)
    const camoufoxExe = path.join(ROOT, 'camoufox', 'firefox', 'firefox.exe');
    const camoufoxExeAlt = path.join(ROOT, 'camoufox', 'camoufox.exe');
    if (!fs.existsSync(camoufoxExe) && !fs.existsSync(camoufoxExeAlt)) {
        errs.push('Camoufox 可执行文件缺失 — camoufox/firefox/firefox.exe 和 camoufox/camoufox.exe 都找不到,请运行: npm run init');
    }
    return errs;
}

// ─── 2) 探针定义(REFINED,来自 critique) ──────────────────────────────
// placement 取值:
//   flat               — params 拼到 body 顶层(覆盖默认 3 字段以外的 key)
//   generation-config  — params 包到 GenerationConfig: {...} 顶层 key
//   parameters         — params 包到 Parameters: {...} 顶层 key
//   inference-config   — params 包到 InferenceConfig: {...} 顶层 key
const PROBES = [
    // 漂移检测:实验开始/结束的同 prompt 基线
    {
        id: 'BL_START',
        prompt: '请用一段话介绍同济大学的历史,包括建校时间、创办人以及校园的主要特色。要求150字左右。',
        paramPlacement: 'flat',
        params: {},
        hypothesis: '实验开始时记录基线,用于检测后端漂移。',
        control: 'drift_baseline_start',
    },
    {
        id: 'BL_END',
        prompt: '请用一段话介绍同济大学的历史,包括建校时间、创办人以及校园的主要特色。要求150字左右。',
        paramPlacement: 'flat',
        params: {},
        hypothesis: '漂移检测,与 BL_START 比对。',
        control: 'drift_baseline_end',
    },

    // T 系列:高方差 prompt(列举 8 个含"风"字成语)对温度敏感
    {
        id: 'T1_flat_t0',
        prompt: '列举8个含有\'风\'字的成语,每行一个,不要解释。',
        paramPlacement: 'flat',
        params: { temperature: 0.0 },
        hypothesis: '高方差 prompt(列举类)对 temp 0 敏感;同时 T1 vs T2 vs T3 可估算忽略-vs-生效边界。',
    },
    {
        id: 'T2_flat_t1',
        prompt: '列举8个含有\'风\'字的成语,每行一个,不要解释。',
        paramPlacement: 'flat',
        params: { temperature: 1.0 },
        hypothesis: '中点温度,作为 T1 和 T3 的插值。',
    },
    {
        id: 'T3_flat_t2',
        prompt: '列举8个含有\'风\'字的成语,每行一个,不要解释。',
        paramPlacement: 'flat',
        params: { temperature: 2.0 },
        hypothesis: '探测温度上限与回退行为。',
    },

    // G 系列:seed 必须配合非零温度才有信号
    {
        id: 'G1_seed42_t15',
        prompt: '列举8个含有\'风\'字的成语,每行一个,不要解释。',
        paramPlacement: 'flat',
        params: { seed: 42, temperature: 1.5 },
        hypothesis: 'Seed 探测必须配合非零温度才有信号;单独 seed=42 无法区分是否生效。',
    },
    {
        id: 'G2_seed42_t15',
        prompt: '列举8个含有\'风\'字的成语,每行一个,不要解释。',
        paramPlacement: 'flat',
        params: { seed: 42, temperature: 1.5 },
        hypothesis: 'Seed 可复现性验证。',
    },

    // J 系列:包装形式枚举(Volcengine/Ark/Bedrock 风格)
    {
        id: 'J1_gencfg',
        prompt: '列举8个含有\'风\'字的成语,每行一个,不要解释。',
        paramPlacement: 'generation-config',
        params: { GenerationConfig: { Temperature: 1.5, TopP: 0.1 } },
        hypothesis: 'Volcengine/Ark 风格 API 常用 GenerationConfig 包装参数;必须测试。',
    },
    {
        id: 'J2_parameters',
        prompt: '列举8个含有\'风\'字的成语,每行一个,不要解释。',
        paramPlacement: 'parameters',
        params: { Parameters: { Temperature: 1.5 } },
        hypothesis: '通用 Parameters 包装探测。',
    },
    {
        id: 'J3_inferencecfg',
        prompt: '列举8个含有\'风\'字的成语,每行一个,不要解释。',
        paramPlacement: 'inference-config',
        params: { InferenceConfig: { Temperature: 1.5 } },
        hypothesis: 'Bedrock 风格包装探测。',
    },

    // P 系列:top_p 对照
    {
        id: 'P1_topp_low',
        prompt: '列举8个含有\'风\'字的成语,每行一个,不要解释。',
        paramPlacement: 'flat',
        params: { top_p: 0.1 },
        hypothesis: '窄 nucleus 采样探测。',
    },
    {
        id: 'P2_topp_high',
        prompt: '列举8个含有\'风\'字的成语,每行一个,不要解释。',
        paramPlacement: 'flat',
        params: { top_p: 0.95 },
        hypothesis: '宽 nucleus 采样探测,作为 P1 对照。',
    },

    // M 系列:max_tokens(中量程 50 vs 大 800,区分精确截断 vs 网络中断)
    {
        id: 'M1_maxtokens_mid',
        prompt: '请详细介绍一下 Python 编程语言的发展历史、主要特性以及在数据科学领域的应用,要求内容全面,字数不少于300字。',
        paramPlacement: 'flat',
        params: { max_tokens: 50 },
        hypothesis: '中等 max_tokens 比 max_tokens=5 更易区分"精确截断"与"网络中断"。',
    },
    {
        id: 'M2_maxtokens_full',
        prompt: '请详细介绍一下 Python 编程语言的发展历史、主要特性以及在数据科学领域的应用,要求内容全面,字数不少于300字。',
        paramPlacement: 'flat',
        params: { max_tokens: 800 },
        hypothesis: '大 max_tokens 探测,确认参数方向正确性。',
    },

    // S 系列:stop token(罕见 token 避免归一化混淆)
    {
        id: 'S1_stop_token',
        prompt: '请写一首关于秋天的五言绝句,要求押韵,写完后请用 <STOP_TOKEN_XYZ_42> 结束整首诗歌。',
        paramPlacement: 'flat',
        params: { stop: ['<STOP_TOKEN_XYZ_42>'] },
        hypothesis: '用罕见 stop token 避免全角/半角归一化混淆;探测 SSE 是否暴露 finish_reason。',
    },

    // K 系列:model 字段是否被消费
    {
        id: 'K1_model_swap',
        prompt: '你好,请用一句话回应。',
        paramPlacement: 'flat',
        params: { model: 'gpt-4-turbo-preview-unknown-99999' },
        hypothesis: '探测后端是否对 model 字段做严格校验,从而推断该字段是否被消费。',
    },
    {
        id: 'K2_model_default',
        prompt: '你好,请用一句话回应。',
        paramPlacement: 'flat',
        params: { model: 'DeepSeek-V4-Pro' },
        hypothesis: '先确认默认模型名称正确(注意 DeepSeek 实际生产型号是 V2/V3,V4 可能是误写)。',
    },

    // N 系列:多 completion
    {
        id: 'N1_n_multi',
        prompt: '列举3个含有\'风\'字的成语,每行一个,不要解释。',
        paramPlacement: 'flat',
        params: { n: 2 },
        hypothesis: '多 completion 探测;OpenAI 风格,Volcengine 经常不支持。',
    },

    // R 系列:response_format(必须配 baseline)
    {
        id: 'R1_json_mode',
        prompt: '请以 JSON 格式输出三个城市的人口(上海/北京/广州),格式: {"cities":[{"name":"...","pop":...}]}。',
        paramPlacement: 'flat',
        params: { response_format: { type: 'json_object' } },
        hypothesis: 'response_format 探测;难以与 prompt 强约束区分,需配合 R0 比对。',
    },
    {
        id: 'R0_json_baseline',
        prompt: '请以 JSON 格式输出三个城市的人口(上海/北京/广州),格式: {"cities":[{"name":"...","pop":...}]}。',
        paramPlacement: 'flat',
        params: {},
        hypothesis: 'R1 必需 baseline。',
    },

    // U 系列:tools/function_calling
    {
        id: 'U1_tools_call',
        prompt: '查询北京今天天气。',
        paramPlacement: 'flat',
        params: {
            tools: [{
                type: 'function',
                function: {
                    name: 'get_weather',
                    description: 'Get current weather',
                    parameters: {
                        type: 'object',
                        properties: { city: { type: 'string' } },
                        required: ['city'],
                    },
                },
            }],
        },
        hypothesis: 'function calling 探测;DeepSeek 模型支持 tool use,但 hiagent 后端可能过滤该字段。',
    },

    // PEN 系列:penalty 双向对照(±2.0),高重复 prompt 统计"妈妈"出现次数
    {
        id: 'PEN1_neg2',
        prompt: '用不少于200字描述你最喜欢的一道菜,要求多次提到\'妈妈\'这个词。',
        paramPlacement: 'flat',
        params: { presence_penalty: -2.0, frequency_penalty: -2.0 },
        hypothesis: '用负 penalty 收集高重复输出,作为 PEN2 的对照。',
    },
    {
        id: 'PEN2_pos2',
        prompt: '用不少于200字描述你最喜欢的一道菜,要求多次提到\'妈妈\'这个词。',
        paramPlacement: 'flat',
        params: { presence_penalty: 2.0, frequency_penalty: 2.0 },
        hypothesis: 'Penalty 双向对照;比单方向测试更可靠。',
    },

    // CONV_REUSE:同 conv 内重复 → 探测后端 conv 缓存
    {
        id: 'CONV_REUSE',
        prompt: '列举8个含有\'风\'字的成语,每行一个。',
        paramPlacement: 'flat',
        params: {},
        hypothesis: 'Conv-level 缓存/会话记忆探测;必须在同一 conv 内,跨 conv 无效。',
    },
];

// ─── 3) 解析 CLI 参数 ──────────────────────────────────────────────────
const rawArgs = process.argv.slice(2);
const args = Object.fromEntries(
    rawArgs.map(a => {
        const m = a.match(/^--([^=]+)=(.*)$/);
        return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
    })
);
const PROBE_FILTER = args.probe || args.p || 'ALL';
const HEADLESS = args.headless === true || process.env.HEADLESS === '1';
const QUICK = args.quick === true; // 跳过 J2/J3/嵌套包装探测

function selectProbes() {
    if (PROBE_FILTER === 'PREFLIGHT') return [];
    if (PROBE_FILTER === 'ALL') return QUICK ? PROBES.filter(p => p.paramPlacement === 'flat') : PROBES;
    const ids = String(PROBE_FILTER).split(',').map(s => s.trim());
    return PROBES.filter(p => ids.includes(p.id));
}

// ─── 4) 预检(早退) ─────────────────────────────────────────────────────
const preErrs = preflight();
if (preErrs.length) {
    console.error('[probe] 预检失败:');
    for (const e of preErrs) console.error('  - ' + e);
    process.exit(2);
}
if (PROBE_FILTER === 'PREFLIGHT') {
    console.log('[probe] 预检通过。');
    process.exit(0);
}

// ─── 5) 启动浏览器 ─────────────────────────────────────────────────────
// Windows 上 path.join(ROOT, ...) 会得到 'E:/...' 形式,直接 import() 报
// ERR_UNSUPPORTED_ESM_URL_SCHEME。需要 pathToFileURL() 转成 file:// 协议。
const { pathToFileURL } = await import('node:url');
const launcherUrl = pathToFileURL(path.join(ROOT, 'src', 'backend', 'engine', 'launcher.js')).href;
const { initBrowserBase } = await import(launcherUrl);
const userDataDir = path.join(ROOT, 'data/camoufoxUserData_tongji');
const stubConfig = {
    browser: {
        headless: HEADLESS,
        humanizeCursor: false,
        fission: true,
        cssInject: { animation: false, filter: false, font: false },
        path: '',
    },
};
console.log(`[probe] 启动浏览器, userDataDir=${userDataDir}, headless=${HEADLESS}`);
const { context, page } = await initBrowserBase(stubConfig, {
    userDataDir,
    instanceName: `probe-${Date.now()}`,
    proxyConfig: null,
});

const TARGET_ORIGIN = 'https://agent.tongji.edu.cn';
const TARGET_URL = TARGET_ORIGIN + '/product/maas/personal/personal-13048/experience';
const WORKSPACE_ID = 'personal-13048';
const API_QUERY = 'Version=2023-08-01&Region=cn-north-1';
const DEFAULT_MODEL = 'DeepSeek-V4-Pro';
const DEFAULT_MODEL_FALLBACK_ID = 'd7nld86ju5g84vm5njf0';

// 注意:不去 page.goto(TARGET_URL)。原因:目标页加载会触发其 JS 错误,
// Playwright Firefox driver 的 pageerror 内部处理在某些情况下会
// 直接崩溃 Node 进程(contextBundle.js:49624 — 已实测复现)。
// 改走 context.request.post:走浏览器网络栈,cookie 自动带,
// 不渲染任何页面 JS,完全规避 pageerror 路径。
console.log(`[probe] 跳过 page.goto,使用 context.request 走网络栈(规避 pageerror 崩溃)`);

// ─── 6) aigwCall — 改用 context.request(走浏览器网络栈,无页面) ────
async function aigwCall(action, body, { timeoutMs = 60_000 } = {}) {
    const url = `${TARGET_ORIGIN}/api/aigw?Action=${action}&${API_QUERY}`;
    // 每次重读 csrf(cookie 可能在 set-cookie 时被轮换)
    const cookies = await context.cookies(TARGET_ORIGIN);
    const csrfCookie = cookies.find(c => c.name === 'x-csrf-token');
    const csrf = csrfCookie ? decodeURIComponent(csrfCookie.value) : '';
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
        const text = await (await res.body().catch(() => Buffer.alloc(0))).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        return { ok: res.ok(), status: res.status(), text: text.slice(0, 8000), json };
    } catch (e) {
        return { ok: false, status: 0, text: '', json: null, error: e.message };
    }
}

// ─── 7) 调 ListModelByWorkspaceGrant 拿到一个真实 serviceId ────────────
let modelServiceId = DEFAULT_MODEL_FALLBACK_ID;
let modelName = DEFAULT_MODEL;
try {
    const lr = await aigwCall('ListModelByWorkspaceGrant', {
        WorkspaceID: WORKSPACE_ID,
        Filter: { IsPublished: true, IsGranted: true, ExcludeWorkspaceID: WORKSPACE_ID, Type: 'text-generation' },
        ListOpt: { Sort: [{ SortField: 'created_at', SortOrder: 'desc' }] },
        PageSize: 50,
        PageNumber: 1,
    }, { timeoutMs: 15_000 });
    if (lr.ok && lr.json?.Result?.Items?.length) {
        const it = lr.json.Result.Items[0];
        modelServiceId = it.ID || DEFAULT_MODEL_FALLBACK_ID;
        modelName = it.ModelName || it.Name || DEFAULT_MODEL;
        console.log(`[probe] discoverModels: 选用 ${modelName} (${modelServiceId})`);
    } else {
        console.warn(`[probe] discoverModels 失败,使用 fallback ${modelName}`);
    }
} catch (e) {
    console.warn(`[probe] discoverModels 异常: ${e.message},使用 fallback`);
}

// ─── 8) 创建会话(每个探针独立 conv,避免 session 缓存污染) ──────────
async function newConversation(label) {
    const cr = await aigwCall('CreateConversation', {
        ConversationName: `probe-${label}-${Date.now()}`,
        WorkspaceID: WORKSPACE_ID,
        Models: [{ ModelServiceID: modelServiceId, ModelName: modelName, PublishSourceType: 'external' }],
    });
    if (!cr.ok || !cr.json?.Result?.ConversationInfo) {
        throw new Error(`CreateConversation 失败: status=${cr.status} body=${cr.text?.slice(0, 400)}`);
    }
    const info = cr.json.Result.ConversationInfo;
    return {
        conversationId: info.ConversationID,
        sessionId: info.ProjectList?.[0]?.SessionID,
    };
}

// ─── 9) 注入 params 到 Chat body(根据 placement) ──────────────────────
function buildChatBody(session, messageId, probe) {
    const base = { SessionID: session.sessionId, MessageID: messageId, WorkspaceID: WORKSPACE_ID };
    const p = probe.params || {};
    switch (probe.paramPlacement) {
        case 'flat':
            // 平铺到 body 顶层(覆盖默认 3 字段以外的 key,SessionID/MessageID/WorkspaceID 保留)
            return { ...base, ...p };
        case 'generation-config':
            return { ...base, GenerationConfig: p.GenerationConfig };
        case 'parameters':
            return { ...base, Parameters: p.Parameters };
        case 'inference-config':
            return { ...base, InferenceConfig: p.InferenceConfig };
        default:
            return { ...base, ...p };
    }
}

// ─── 10) 跑一个探针 ────────────────────────────────────────────────────
async function runOne(probe) {
    const t0 = Date.now();
    let session = null;
    let messageId = null;
    let chatResult = null;
    let error = null;

    try {
        session = await newConversation(probe.id);
    } catch (e) {
        error = `SESSION_INIT_FAIL: ${e.message}`;
        return { id: probe.id, error, durationMs: Date.now() - t0 };
    }

    // BatchCreateMessages 上传 prompt
    try {
        const br = await aigwCall('BatchCreateMessages', {
            WorkspaceID: WORKSPACE_ID,
            ConversationID: session.conversationId,
            MessageList: [{
                SessionID: session.sessionId,
                Content: probe.prompt,
                ContentType: 'text',
            }],
        });
        if (!br.ok || !br.json?.Result?.MessageList) {
            error = `BatchCreateMessages 失败: status=${br.status} body=${br.text?.slice(0, 400)}`;
            return { id: probe.id, error, durationMs: Date.now() - t0, session };
        }
        // tongji.js 用 AuthorRole=2 锚定 user MessageID(可能因后端变更而失效 — 见 critique)
        const userMsgs = br.json.Result.MessageList.filter(x => x.AuthorRole === 2);
        const last = userMsgs.length ? userMsgs[userMsgs.length - 1]
                                     : br.json.Result.MessageList[br.json.Result.MessageList.length - 1];
        messageId = last.MessageID;
    } catch (e) {
        error = `BatchCreateMessages 异常: ${e.message}`;
        return { id: probe.id, error, durationMs: Date.now() - t0, session };
    }

    // Action=Chat,带 60s timeout。改用 context.request 走网络栈(同 aigwCall 注释)。
    const body = buildChatBody(session, messageId, probe);
    try {
        const url = `${TARGET_ORIGIN}/api/bypass/aigw?Action=Chat&${API_QUERY}`;
        const cookies = await context.cookies(TARGET_ORIGIN);
        const csrfCookie = cookies.find(c => c.name === 'x-csrf-token');
        const csrf = csrfCookie ? decodeURIComponent(csrfCookie.value) : '';
        const res = await context.request.post(url, {
            headers: {
                'Accept': 'text/event-stream',
                'Content-Type': 'application/json',
                'x-csrf-token': csrf,
                'x-top-region': 'cn-north-1',
                'accept-language': 'zh',
            },
            data: JSON.stringify(body),
            timeout: 60_000,
        });
        const buf = await res.body().catch(() => Buffer.alloc(0));
        const text = buf.toString('utf8');
        chatResult = { ok: res.ok(), status: res.status(), body: text };
    } catch (e) {
        error = `Chat fetch 异常: ${e.message}`;
    }

    const durationMs = Date.now() - t0;

    // 解析 SSE 提取 fullText(reasoning_content 也算)
    let fullText = '';
    let reasoningText = '';
    const sseBody = chatResult?.body || '';
    if (sseBody) {
        const frames = sseBody.split(/\r?\n\r?\n/);
        for (const frame of frames) {
            for (const line of frame.split(/\r?\n/)) {
                if (!line.startsWith('data:')) continue;
                const dataStr = line.slice(5).trim();
                if (!dataStr || dataStr === '[DONE]') continue;
                let d;
                try { d = JSON.parse(dataStr); } catch { continue; }
                const choice = d?.choices?.[0];
                const delta = choice?.delta;
                if (!delta) continue;
                if (typeof delta.content === 'string') fullText += delta.content;
                else if (typeof delta.reasoning_content === 'string') reasoningText += delta.reasoning_content;
            }
        }
    }

    return {
        id: probe.id,
        prompt: probe.prompt,
        placement: probe.paramPlacement,
        requestBody: body,
        httpStatus: chatResult?.status ?? 0,
        fullSseBody: sseBody.slice(0, 16_000), // 限 16KB 避免巨大文件
        contentLength: fullText.length,
        reasoningLength: reasoningText.length,
        fullText,
        reasoningText,
        durationMs,
        error: error || chatResult?.error || undefined,
        hypothesis: probe.hypothesis,
    };
}

// ─── 11) 分类判定(verdict) ─────────────────────────────────────────────
function classifyProbe(probeResult, baselineContentLength) {
    const status = probeResult.httpStatus;
    if (status === 400 || status === 422) return { classification: 'REJECTED_400', reason: `HTTP ${status}` };
    if (status === 0 || probeResult.error) return { classification: 'NETWORK_ERROR', reason: probeResult.error };
    if (status !== 200) return { classification: 'UNUSUAL_STATUS', reason: `HTTP ${status}` };
    // 200 OK:比对 baseline 字符数
    const len = probeResult.contentLength;
    if (!baselineContentLength || baselineContentLength === 0) {
        return { classification: 'UNKNOWN', reason: '无 baseline 字符数,无法比对' };
    }
    const ratio = Math.abs(len - baselineContentLength) / baselineContentLength;
    if (ratio > 0.30) return { classification: 'ACCEPTED_EFFECTIVE', reason: `内容长度变化 ${(ratio * 100).toFixed(1)}%` };
    return { classification: 'ACCEPTED_IGNORED', reason: `长度变化 < 30% (${(ratio * 100).toFixed(1)}%)` };
}

// ─── 12) 主循环 ────────────────────────────────────────────────────────
const selected = selectProbes();
console.log(`[probe] 将执行 ${selected.length} 个探针 (filter=${PROBE_FILTER}, quick=${QUICK})`);

const runResults = [];
let baselineContentLength = null;
try {
    for (let i = 0; i < selected.length; i++) {
        const probe = selected[i];
        console.log(`\n[probe ${i + 1}/${selected.length}] ${probe.id} placement=${probe.paramPlacement} params=${JSON.stringify(probe.params)}`);
        const r = await runOne(probe);
        runResults.push(r);

        // BL_START 提供初始 baseline
        if (probe.id === 'BL_START' && r.contentLength) {
            baselineContentLength = r.contentLength;
        }
        // 兜底:如果 BL_START 还没跑,取第一个成功的 fullText
        if (!baselineContentLength && r.contentLength > 0) {
            baselineContentLength = r.contentLength;
        }

        // 一行表格: id | param | status | chars | ms | placement
        const paramBrief = JSON.stringify(probe.params).slice(0, 40);
        const row = [r.id, paramBrief, r.httpStatus, r.contentLength, r.durationMs, r.placement].join(' | ');
        console.log(row);
    }
} finally {
    // 写文件
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const outDir = path.join(ROOT, 'data/logs');
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, `probe-${ts}.json`);

    // 后置:添加 verdict + drift 检查(BL_START vs BL_END)
    const blStart = runResults.find(r => r.id === 'BL_START');
    const blEnd = runResults.find(r => r.id === 'BL_END');
    let driftDetected = false;
    if (blStart && blEnd && blStart.contentLength && blEnd.contentLength) {
        const driftRatio = Math.abs(blStart.contentLength - blEnd.contentLength) / Math.max(blStart.contentLength, 1);
        driftDetected = driftRatio > 0.10;
    }

    const verdicts = {};
    for (const r of runResults) {
        const v = classifyProbe(r, baselineContentLength);
        verdicts[r.id] = v;
    }

    const output = {
        runAt: new Date().toISOString(),
        targetUrl: TARGET_URL,
        workspaceId: WORKSPACE_ID,
        modelUsed: { name: modelName, serviceId: modelServiceId },
        baselineContentLength,
        driftDetected,
        probes: runResults,
        verdicts,
    };
    fs.writeFileSync(outFile, JSON.stringify(output, null, 2), 'utf-8');
    console.log(`\n[probe] 结果已写入 ${outFile}`);
    console.log(`[probe] baseline 字符数=${baselineContentLength}  driftDetected=${driftDetected}`);

    await context.close();
}

console.log('[probe] 完成。');
