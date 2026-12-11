import test from 'node:test';
import assert from 'node:assert/strict';
import { renderOAuthPage } from '../src/oauth-page.mjs';
import { version } from '../src/plugin-info.mjs';
import { startLoopbackLogin } from '../vendor/gemini-app2api/native-wire/oauth-loopback.mjs';

test('OAuth loopback confirms the exchange in the branded page without echoing credentials', async t => {
  const login = await startLoopbackLogin({ clientId: '1-test.apps.googleusercontent.com', scopes: ['openid'],
    nativeLoopback: true }, { renderCallbackPage: renderOAuthPage,
    async fetchImpl() { return { ok: true, json: async () => ({ access_token: ['secret', 'fixture'].join('-') }) }; } });
  t.after(() => login.close());
  const url = new URL(login.redirectUri);
  url.searchParams.set('state', new URL(login.authorizationUrl).searchParams.get('state'));
  url.searchParams.set('code', 'fixture-secret-code');
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /script-src 'none'/);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  const page = await response.text();
  assert.match(page, /Gemini Bridge for Antigravity/);
  assert.ok(page.includes(`v${version}`));
  assert.doesNotMatch(page, /fixture-secret-code|secret-fixture|<script/);
  await login.done;
});
