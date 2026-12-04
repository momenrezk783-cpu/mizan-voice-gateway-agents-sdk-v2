import assert from 'node:assert/strict';
import {importTs} from './helpers/runtime.mjs';

const {createSmtpMailer} = await importTs('src/lib/mail/smtp.ts');
const {zohoMailConfig} = await importTs('src/lib/mail/zoho-config.ts');

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fakeServer(script = {}) {
  let controller;
  let buffer = '';
  let dataMode = false;
  let body = '';
  const commands = [];
  const readable = new ReadableStream({
    start(value) {
      controller = value;
      controller.enqueue(encoder.encode((script.greeting ?? '220 smtp.zoho.com ESMTP') + '\r\n'));
    },
  });
  const respond = (value) => {
    if (!script.stall) controller.enqueue(encoder.encode(value + '\r\n'));
  };
  const writable = new WritableStream({
    write(chunk) {
      buffer += decoder.decode(chunk, {stream: true});
      for (;;) {
        if (dataMode) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          body = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          dataMode = false;
          respond(`${script.data ?? 250} queued`);
          continue;
        }
        const newline = buffer.indexOf('\r\n');
        if (newline < 0) return;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);
        commands.push(line);
        if (line.startsWith('EHLO ')) respond('250-smtp.zoho.com\r\n250-AUTH PLAIN LOGIN\r\n250 OK');
        else if (line.startsWith('AUTH PLAIN ')) respond(`${script.auth ?? 235} authentication`);
        else if (line === 'STARTTLS') respond('220 ready');
        else if (line.startsWith('MAIL FROM:')) respond(`${script.mail ?? 250} sender`);
        else if (line.startsWith('RCPT TO:')) respond(`${script.rcpt ?? 250} recipient`);
        else if (line === 'DATA') {
          dataMode = true;
          if (!script.stall) respond('354 go');
        } else if (line === 'QUIT') respond('221 bye');
        else respond('500 unknown');
      }
    },
  });
  let closed = false;
  const socket = {
    readable,
    writable,
    opened: Promise.resolve({}),
    close: async () => {
      if (closed) return;
      closed = true;
      try {controller.close();} catch {}
    },
    startTls: () => socket,
  };
  const connector = (address, options) => {
    connector.address = address;
    connector.options = options;
    connector.calls += 1;
    return socket;
  };
  connector.calls = 0;
  connector.commands = commands;
  connector.body = () => body;
  return connector;
}

const base = {
  host: 'smtp.zoho.com',
  port: 465,
  username: 'no-reply@mizanconsult.com',
  password: 'app-password-example',
  from: 'no-reply@mizanconsult.com',
  fromName: 'ميزان',
  secure: 'tls',
  timeoutMs: 2000,
};
const message = {
  to: 'customer@example.com',
  subject: 'تذكير بفاتورة متأخرة',
  text: 'فاتورتك متأخرة.\nمن فضلك حوّل المبلغ.',
};

let groups = 0;
async function test(name, run) {
  await run();
  groups += 1;
  console.log('PASS ' + name);
}

await test('sends UTF-8 mail over implicit TLS with AUTH PLAIN', async () => {
  const connector = fakeServer();
  const result = await createSmtpMailer(base, connector).send(message);
  assert.deepEqual(result, {ok: true});
  assert.deepEqual(connector.address, {hostname: 'smtp.zoho.com', port: 465});
  assert.deepEqual(connector.options, {secureTransport: 'on', allowHalfOpen: false});
  assert.equal(connector.calls, 1);
  const auth = connector.commands.find((line) => line.startsWith('AUTH PLAIN '));
  assert.ok(auth);
  assert.equal(
    Buffer.from(auth.slice('AUTH PLAIN '.length), 'base64').toString('utf8'),
    '\0no-reply@mizanconsult.com\0app-password-example',
  );
  assert.ok(connector.commands.includes('MAIL FROM:<no-reply@mizanconsult.com>'));
  assert.ok(connector.commands.includes('RCPT TO:<customer@example.com>'));
  assert.ok(connector.commands.includes('DATA'));
  const raw = connector.body();
  const split = raw.indexOf('\r\n\r\n');
  assert.ok(split > 0);
  const headers = raw.slice(0, split);
  const encoded = raw.slice(split + 4);
  assert.match(headers, /^Subject: =\?UTF-8\?B\?/m);
  assert.match(headers, /^From: =\?UTF-8\?B\?/m);
  assert.match(headers, /^Content-Transfer-Encoding: base64$/m);
  assert.equal(Buffer.from(encoded.replace(/\r\n/g, ''), 'base64').toString('utf8'), message.text);
  assert.ok(!/(?<!\r)\n/.test(raw), 'wire format uses CRLF only');
});

await test('upgrades with STARTTLS, re-sends EHLO and uses the upgraded socket', async () => {
  const connector = fakeServer();
  const result = await createSmtpMailer({...base, port: 587, secure: 'starttls'}, connector).send(message);
  assert.deepEqual(result, {ok: true});
  assert.deepEqual(connector.options, {secureTransport: 'starttls', allowHalfOpen: false});
  assert.equal(connector.commands.filter((line) => line.startsWith('EHLO ')).length, 2);
  assert.ok(connector.commands.includes('STARTTLS'));
});

await test('rejects invalid messages before opening a connection', async () => {
  let calls = 0;
  const connector = () => {
    calls += 1;
    throw new Error('must not connect');
  };
  const mailer = createSmtpMailer(base, connector);
  for (const value of [
    {...message, to: 'customer@example.com\r\nBcc: attacker@example.com'},
    {...message, subject: 'x\r\nBcc: attacker@example.com'},
    {...message, to: 'not-an-email'},
    {...message, text: ''},
    {...message, text: 'x'.repeat(200_001)},
    {...message, replyTo: 'bad'},
  ]) {
    assert.deepEqual(await mailer.send(value), {ok: false, code: 'invalid_message', retryable: false});
  }
  assert.equal(calls, 0);
});

await test('maps permanent auth, recipient and provider failures without retrying', async () => {
  const auth = await createSmtpMailer(base, fakeServer({auth: 535})).send(message);
  assert.deepEqual(auth, {ok: false, code: 'auth_rejected', retryable: false});
  const recipient = await createSmtpMailer(base, fakeServer({rcpt: 550})).send(message);
  assert.deepEqual(recipient, {ok: false, code: 'recipient_rejected', retryable: false});
  const provider = await createSmtpMailer(base, fakeServer({data: 554})).send(message);
  assert.deepEqual(provider, {ok: false, code: 'provider_rejected', retryable: false});
});

await test('maps transient recipient and network failures as retryable', async () => {
  const transient = await createSmtpMailer(base, fakeServer({rcpt: 450})).send(message);
  assert.deepEqual(transient, {ok: false, code: 'recipient_rejected', retryable: true});
  const timeout = await createSmtpMailer({...base, timeoutMs: 150}, fakeServer({stall: true})).send(message);
  assert.deepEqual(timeout, {ok: false, code: 'network', retryable: true});
});

await test('refuses incomplete configuration at construction', async () => {
  assert.throws(() => createSmtpMailer({...base, password: ''}, fakeServer()), /not_configured/);
  assert.throws(() => createSmtpMailer({...base, host: 'bad host'}, fakeServer()), /not_configured/);
  assert.throws(() => createSmtpMailer({...base, timeoutMs: 10}, fakeServer()), /not_configured/);
});

await test('zohoMailConfig maps Zoho defaults without exposing secrets', async () => {
  assert.equal(zohoMailConfig({}), null);
  assert.equal(zohoMailConfig({ZOHO_SMTP_USER: 'bad', ZOHO_SMTP_PASSWORD: 'x'}), null);
  const config = zohoMailConfig({
    ZOHO_SMTP_USER: 'no-reply@mizanconsult.com',
    ZOHO_SMTP_PASSWORD: 'app-pass',
    ZOHO_MAIL_FROM_NAME: 'ميزان',
  });
  assert.equal(config.host, 'smtp.zoho.com');
  assert.equal(config.port, 465);
  assert.equal(config.secure, 'tls');
  assert.equal(config.from, 'no-reply@mizanconsult.com');
  assert.equal(config.fromName, 'ميزان');
  assert.equal(
    zohoMailConfig({
      ZOHO_SMTP_USER: 'no-reply@mizanconsult.com',
      ZOHO_SMTP_PASSWORD: 'app-pass',
      ZOHO_SMTP_PORT: '587',
    }).secure,
    'starttls',
  );
});

console.log(`PASS ${groups} mailer groups`);

const {createZohoMailApiMailer} = await importTs("src/lib/mail/zoho-api.ts");
await test("Zoho Mail API uses only dedicated preview OAuth and its verified sender", async () => {
  const env = {
    ENVIRONMENT: "preview", ZOHO_MAIL_API_REGION: "eu",
    ZOHO_MAIL_API_CLIENT_ID: "mail-client", ZOHO_MAIL_API_CLIENT_SECRET: "mail-secret",
    ZOHO_MAIL_API_REFRESH_TOKEN: "mail-refresh",
    ZOHO_MAIL_FROM: "sender@example.com", ZOHO_MAIL_API_TEST_RECIPIENT: "test@example.com",
  };
  const paths = [];
  const message = { to: "test@example.com", text: "Preview text", subject: "Preview" };
  const fetcher = async (url, init) => {
    paths.push(url);
    assert.equal(init.redirect, "error");
    if (paths.length === 1) {
      assert.equal(init.body.get("refresh_token"), "mail-refresh");
      return Response.json({ access_token: "test-token" });
    }
    assert.equal(init.headers.Authorization, "Zoho-oauthtoken test-token");
    if (paths.length === 2) return Response.json({
      status: { code: 200 }, data: [{ accountId: "2560636000000008002", primaryEmailAddress: "sender@example.com" }],
    });
    assert.equal(JSON.parse(init.body).mailFormat, "plaintext");
    return Response.json({ status: { code: 200 } });
  };
  assert.deepEqual(await createZohoMailApiMailer({...env, ENVIRONMENT: "production"}, fetcher).send(message),
    { ok: false, code: "not_configured", retryable: false });
  assert.deepEqual(await createZohoMailApiMailer(env, fetcher).send({...message, to: "other@example.com"}),
    { ok: false, code: "recipient_rejected", retryable: false });
  assert.deepEqual(paths, []);
  assert.deepEqual(await createZohoMailApiMailer(env, fetcher).send(message), { ok: true });
  assert.deepEqual(paths, [
    "https://accounts.zoho.eu/oauth/v2/token", "https://mail.zoho.eu/api/accounts",
    "https://mail.zoho.eu/api/accounts/2560636000000008002/messages",
  ]);
});
