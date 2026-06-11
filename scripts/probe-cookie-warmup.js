/**
 * scripts/probe-cookie-warmup.js
 * ─────────────────────────────────────────────────────────────────────────
 * 极小测试:尝试 navigate 到 agent.tongji.edu.cn 简单 URL,看 pageerror 是否触发,
 * 如果不触发就读 cookies 看 x-csrf-token 有没有被设上。
 *
 * 这是连接 supervisor worker 那条死路径的唯一桥梁。
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 与其他 probe 脚本一致,用 __dirname 派生项目根(避免硬编码 Windows 路径)
const ROOT = path.resolve(__dirname, '..');
const { initBrowserBase } = await import(pathToFileURL(path.join(ROOT, 'src/backend/engine/launcher.js')).href);
const userDataDir = path.join(ROOT, 'data/camoufoxUserData_tongji');
const { context, page } = await initBrowserBase(
    { browser: { headless: false, humanizeCursor: false, fission: true, cssInject: { animation: false, filter: false, font: false }, path: '' } },
    { userDataDir, instanceName: `probe-warmup-${Date.now()}`, proxyConfig: null }
);

// 先记 cookie 数(只 agent.tongji.edu.cn 域)
let cookiesBefore = await context.cookies('https://agent.tongji.edu.cn');
console.log('cookies BEFORE navigate:', cookiesBefore.length);
console.log('  csrf cookie present:', cookiesBefore.some(c => c.name === 'x-csrf-token'));

// 试 1: navigate 到根 URL (简单,可能没那么多 JS)
const testUrls = [
    'https://agent.tongji.edu.cn/',
    'https://agent.tongji.edu.cn/product/maas/personal/personal-13048/experience',
];

// 注册 pageerror 抑制
let pageErrorCount = 0;
page.on('pageerror', err => { pageErrorCount++; console.log('  [pageerror suppressed]', err.message?.slice(0, 100)); });
page.on('crash', () => console.log('  [page CRASH]'));

for (const url of testUrls) {
    console.log(`\n--- navigate ${url} ---`);
    try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        console.log(`  goto OK, pageError so far: ${pageErrorCount}`);
    } catch (e) {
        console.log(`  goto FAILED: ${e.message?.slice(0, 200)}`);
        console.log(`  pageError so far: ${pageErrorCount}`);
        // 看进程是否还活着
        try {
            const title = await page.title();
            console.log(`  page.title() after error: "${title}"`);
        } catch (e2) {
            console.log(`  page is dead: ${e2.message?.slice(0, 100)}`);
            break;
        }
    }

    const cookiesAfter = await context.cookies('https://agent.tongji.edu.cn');
    console.log(`  cookies AFTER navigate to ${url}:`, cookiesAfter.length);
    const csrf = cookiesAfter.find(c => c.name === 'x-csrf-token');
    console.log('  csrf cookie present:', !!csrf, csrf ? `value=${csrf.value.slice(0,40)}...` : '');
    cookiesAfter.forEach(c => console.log('    -', c.name, '@', c.domain, 'vlen=', c.value.length));
}

console.log(`\n--- 总结: 总 pageerror 数 = ${pageErrorCount} ---`);
await context.close();
process.exit(0);
