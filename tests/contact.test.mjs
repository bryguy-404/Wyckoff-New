import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequestPost } from '../functions/api/contact.ts';

const hostname = 'www.wyckoffconsulting.com';
const env = {
  TURNSTILE_SECRET_KEY: 'test-only-secret',
  RESEND_API_KEY: 'test-only-mail-key',
  RESEND_FROM_EMAIL: 'Website <website@example.com>',
  CONTACT_TO_EMAIL: 'first@example.com, second@example.com',
};
const payload = {
  name: 'Example Visitor',
  email: 'visitor@example.com',
  company: 'Example Company',
  message: 'A legitimate inquiry.',
  'cf-turnstile-response': 'test-only-token',
};
const verified = { success: true, hostname, action: 'contact' };

function context(body = payload, overrides = {}) {
  return {
    request: new Request(`https://${hostname}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.10' },
      body: JSON.stringify(body),
    }),
    env: { ...env, ...overrides },
  };
}

function intercept(t, verification = verified, mailStatus = 200) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      if (verification instanceof Error) throw verification;
      if (verification instanceof Response) return verification;
      return Response.json(verification);
    }
    assert.equal(url, 'https://api.resend.com/emails');
    return Response.json({ id: 'mock-email' }, { status: mailStatus });
  });
  return calls;
}

for (const [name, token] of [
  ['missing', undefined], ['empty', ''], ['not a string', {}], ['overlong', 'x'.repeat(2049)],
]) {
  test(`a ${name} token cannot contact Cloudflare or send email`, async (t) => {
    const calls = intercept(t);
    const response = await onRequestPost(context({ ...payload, 'cf-turnstile-response': token }));
    assert.equal(response.status, 400);
    assert.equal(calls.length, 0);
  });
}

for (const [name, result] of [
  ['failed challenge', { success: false, 'error-codes': ['invalid-input-response'] }],
  ['expired or replayed token', { success: false, 'error-codes': ['timeout-or-duplicate'] }],
  ['wrong hostname', { ...verified, hostname: 'unrelated.example.com' }],
  ['wrong action', { ...verified, action: 'login' }],
  ['missing action', { success: true, hostname }],
  ['non-boolean success', { ...verified, success: 'true' }],
  ['empty result', null],
]) {
  test(`${name} cannot reach the email service`, async (t) => {
    const calls = intercept(t, result);
    const response = await onRequestPost(context());
    assert.equal(response.status, 403);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /siteverify$/);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  });
}

for (const [name, failure] of [
  ['network failure', new Error('network unavailable')],
  ['timeout', new DOMException('Timed out', 'TimeoutError')],
  ['HTTP failure', new Response('unavailable', { status: 503 })],
  ['invalid JSON', new Response('not json', { status: 200 })],
]) {
  test(`verification ${name} fails closed`, async (t) => {
    const calls = intercept(t, failure);
    const response = await onRequestPost(context());
    assert.equal(response.status, 503);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(await response.text(), /test-only-secret|test-only-mail-key/);
  });
}

test('a missing secret cannot bypass verification', async (t) => {
  const calls = intercept(t);
  const response = await onRequestPost(context(payload, { TURNSTILE_SECRET_KEY: undefined }));
  assert.equal(response.status, 503);
  assert.equal(calls.length, 0);
});

test('the honeypot still drops spam without contacting either service', async (t) => {
  const calls = intercept(t);
  const response = await onRequestPost(context({ website: 'spam.example.com' }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls.length, 0);
});

test('malformed JSON values return validation errors instead of throwing', async (t) => {
  const calls = intercept(t);
  for (const body of [null, [], 'invalid', { ...payload, name: {} }, { ...payload, email: 123 }]) {
    const response = await onRequestPost(context(body));
    assert.equal(response.status, 400);
  }
  assert.equal(calls.length, 0);
});

test('a verified inquiry preserves recipients, reply-to and HTML escaping', async (t) => {
  const calls = intercept(t);
  const response = await onRequestPost(context({ ...payload, name: 'Visitor <Test>', message: '<script>test</script>\nSecond line' }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /siteverify$/);
  assert.deepEqual(calls[0].body, {
    secret: env.TURNSTILE_SECRET_KEY,
    response: payload['cf-turnstile-response'],
    remoteip: '192.0.2.10',
  });
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  const mail = calls[1].body;
  assert.deepEqual(mail.to, ['first@example.com', 'second@example.com']);
  assert.equal(mail.from, env.RESEND_FROM_EMAIL);
  assert.equal(mail.reply_to, payload.email);
  assert.match(mail.html, /Visitor &lt;Test&gt;/);
  assert.match(mail.html, /&lt;script&gt;test&lt;\/script&gt;<br>Second line/);
  assert.doesNotMatch(JSON.stringify(mail), /test-only-secret|test-only-token/);
});

test('preview without mail configuration verifies the token but sends no mail', async (t) => {
  const calls = intercept(t);
  const response = await onRequestPost(context(payload, { RESEND_API_KEY: undefined }));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'The contact form is not configured yet.' });
  assert.equal(calls.length, 1);
});

test('mail delivery failures are not reported as success', async (t) => {
  const calls = intercept(t, verified, 502);
  const response = await onRequestPost(context());
  assert.equal(response.status, 502);
  assert.equal(calls.length, 2);
});
