'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withServer } = require('./helpers');

test('SITE_PASSWORD 访问门：未登录拦截页面与 API，健康检查放行，登录后 Cookie 正常访问', async () => {
  await withServer(async ({ baseUrl }) => {
    // 健康检查留给 Render 探活，不需要密码
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);

    // 未登录访问首页：返回登录页而非榜单页面，并带 noindex 响应头
    const home = await fetch(`${baseUrl}/`);
    assert.equal(home.status, 200);
    const homeText = await home.text();
    assert.ok(homeText.includes('name="password"'), '应渲染密码输入框');
    assert.ok(!homeText.includes('id="rank-tbody"'), '不应泄露榜单页面结构');
    assert.equal(home.headers.get('x-robots-tag'), 'noindex, nofollow');

    // 未登录访问 API：401 AUTH_REQUIRED
    const api = await fetch(`${baseUrl}/api/leaderboard`);
    assert.equal(api.status, 401);
    assert.ok((await api.text()).includes('AUTH_REQUIRED'));

    // 错误密码：401 并提示
    const bad = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: 'wrong-password' }).toString(),
    });
    assert.equal(bad.status, 401);
    assert.ok((await bad.text()).includes('密码不正确'));

    // 正确密码：302 跳回首页并种下 HttpOnly Cookie
    const login = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-Proto': 'https',
      },
      body: new URLSearchParams({ password: 'friend-pass-2026' }).toString(),
    });
    assert.equal(login.status, 302);
    assert.equal(login.headers.get('location'), '/');
    const setCookie = login.headers.get('set-cookie') || '';
    assert.ok(setCookie.startsWith('ammo_auth='));
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('Secure'), 'HTTPS 代理下应带 Secure 标记');

    const cookiePair = setCookie.split(';')[0];
    const authedHome = await fetch(`${baseUrl}/`, { headers: { Cookie: cookiePair } });
    assert.equal(authedHome.status, 200);
    const authedText = await authedHome.text();
    assert.ok(authedText.includes('id="rank-tbody"'), '登录后应看到正式榜单页');
    assert.ok(!authedText.includes('name="password"'));

    const authedApi = await fetch(`${baseUrl}/api/leaderboard`, { headers: { Cookie: cookiePair } });
    assert.equal(authedApi.status, 200);

    // 兼容 Basic Auth（curl / 脚本调用）
    const basic = await fetch(`${baseUrl}/api/overview`, {
      headers: { Authorization: `Basic ${Buffer.from('user:friend-pass-2026').toString('base64')}` },
    });
    assert.equal(basic.status, 200);

    // 退出登录清除 Cookie
    const logout = await fetch(`${baseUrl}/logout`, { redirect: 'manual' });
    assert.equal(logout.status, 302);
    assert.ok((logout.headers.get('set-cookie') || '').includes('Max-Age=0'));
  }, { env: { sitePassword: 'friend-pass-2026' } });
});

test('SITE_PASSWORD 暴力尝试限速：同一 IP 连续输错 8 次后返回 429', async () => {
  await withServer(async ({ baseUrl }) => {
    for (let i = 0; i < 8; i += 1) {
      const res = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'password=nope',
      });
      assert.equal(res.status, 401);
    }
    const limited = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'password=nope',
    });
    assert.equal(limited.status, 429);
  }, { env: { sitePassword: 'another-secret-pw' } });
});

test('未设置 SITE_PASSWORD 时本地访问完全不受影响', async () => {
  await withServer(async ({ baseUrl }) => {
    const home = await fetch(`${baseUrl}/`);
    assert.equal(home.status, 200);
    const text = await home.text();
    assert.ok(text.includes('id="rank-tbody"'));
    assert.ok(!text.includes('name="password"'));
    const api = await fetch(`${baseUrl}/api/overview`);
    assert.equal(api.status, 200);
  });
});
