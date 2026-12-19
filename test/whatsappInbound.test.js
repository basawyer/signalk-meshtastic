const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_POLL_INTERVAL_SECONDS,
  pollIntervalMs,
  forwardingEnabled,
  isDirectChat,
  formatIncoming,
  startWhatsAppPoller,
} = require('../plugin/whatsappInbound');

function settings(overrides = {}) {
  return {
    url: 'http://waha.local:3000',
    api_key: 'key',
    session: 'default',
    forward_incoming: true,
    poll_interval_seconds: 120,
    ...overrides,
  };
}

function chat(overrides = {}, msgOverrides = {}) {
  const now = Math.floor(Date.now() / 1000) + 5;
  return {
    id: '15551234567@c.us',
    name: 'Alice',
    ...overrides,
    lastMessage: {
      id: 'false_15551234567@c.us_AAA',
      timestamp: now,
      from: '15551234567@c.us',
      fromMe: false,
      body: 'Are you back for dinner?',
      hasMedia: false,
      _data: { Info: { PushName: 'Alice' } },
      ...msgOverrides,
    },
  };
}

const quietApp = { debug: () => {}, error: () => {} };

describe('whatsapp inbound', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('only enables forwarding with forward_incoming and a url', () => {
    assert.equal(forwardingEnabled(settings()), true);
    assert.equal(forwardingEnabled(settings({ forward_incoming: false })), false);
    assert.equal(forwardingEnabled(settings({ url: '' })), false);
    assert.equal(forwardingEnabled(undefined), false);
  });

  it('defaults poll interval to 120s and enforces 10s minimum', () => {
    assert.equal(DEFAULT_POLL_INTERVAL_SECONDS, 120);
    assert.equal(pollIntervalMs({}), 120000);
    assert.equal(pollIntervalMs({ poll_interval_seconds: 3 }), 120000);
    assert.equal(pollIntervalMs({ poll_interval_seconds: 60 }), 60000);
  });

  it('identifies direct chats only', () => {
    assert.equal(isDirectChat('15551234567@c.us'), true);
    assert.equal(isDirectChat('123456@lid'), true);
    assert.equal(isDirectChat('120363000000@g.us'), false);
    assert.equal(isDirectChat('status@broadcast'), false);
  });

  it('formats sender number and name', async () => {
    const text = await formatIncoming(chat().lastMessage, settings());
    assert.equal(text, 'WA +15551234567 (Alice): Are you back for dinner?');
  });

  it('resolves @lid senders to a phone number via WAHA', async () => {
    let capturedUrl;
    let capturedHeaders;
    global.fetch = async (url, options) => {
      capturedUrl = url;
      capturedHeaders = options.headers;
      return { ok: true, json: async () => ({ lid: '999@lid', pn: '15559876543@c.us' }) };
    };
    const text = await formatIncoming(
      chat({}, { from: '999@lid', _data: { pushName: 'Bob' } }).lastMessage,
      settings(),
    );
    assert.equal(capturedUrl, 'http://waha.local:3000/api/default/lids/999');
    assert.equal(capturedHeaders['X-Api-Key'], 'key');
    assert.equal(text, 'WA +15559876543 (Bob): Are you back for dinner?');
  });

  it('falls back to the name when an @lid has no known number', async () => {
    global.fetch = async () => ({ ok: true, json: async () => ({ lid: '999@lid', pn: null }) });
    const text = await formatIncoming(
      chat({}, { from: '999@lid', _data: { pushName: 'Bob' } }).lastMessage,
      settings(),
    );
    assert.equal(text, 'WA Bob: Are you back for dinner?');
  });

  it('marks media messages', async () => {
    const text = await formatIncoming(chat({}, { body: '', hasMedia: true }).lastMessage, settings());
    assert.equal(text, 'WA +15551234567 (Alice): [media]');
  });

  it('polls WAHA, forwards new direct messages once, and ignores old/group/self messages', async () => {
    const oldTimestamp = Math.floor(Date.now() / 1000) - 300;
    const overview = [
      chat(),
      chat({ id: '120363000000@g.us', name: 'Crew Group' }, { id: 'grp_1', from: '120363000000@g.us' }),
      chat({ id: '15550001111@c.us' }, { id: 'self_1', fromMe: true }),
      chat({ id: '15550002222@c.us' }, { id: 'old_1', timestamp: oldTimestamp }),
    ];

    let capturedUrl;
    let capturedHeaders;
    global.fetch = async (url, options) => {
      capturedUrl = url;
      capturedHeaders = options.headers;
      return { ok: true, json: async () => overview };
    };

    // Temporarily override setInterval so the test runs immediately without waiting 10s+.
    const originalSetInterval = global.setInterval;
    const originalClearInterval = global.clearInterval;
    let tick;
    global.setInterval = (fn) => {
      tick = fn;
      return { unref: () => {} };
    };
    global.clearInterval = () => {};

    const forwarded = [];
    let stop;
    try {
      stop = startWhatsAppPoller(settings(), quietApp, async (pages) => {
        forwarded.push(pages);
      });
      await tick();
      await tick();
    } finally {
      if (stop) {
        stop();
      }
      global.setInterval = originalSetInterval;
      global.clearInterval = originalClearInterval;
    }

    assert.equal(capturedUrl, 'http://waha.local:3000/api/default/chats/overview?limit=20');
    assert.equal(capturedHeaders['X-Api-Key'], 'key');
    assert.deepEqual(forwarded, [['WA +15551234567 (Alice): Are you back for dinner?']]);
  });

  it('paginates long incoming WhatsApp messages over 200 bytes', async () => {
    const longBody = 'word '.repeat(60).trim();
    global.fetch = async () => ({
      ok: true,
      json: async () => [chat({}, { id: 'long_1', body: longBody })],
    });

    const originalSetInterval = global.setInterval;
    const originalClearInterval = global.clearInterval;
    let tick;
    global.setInterval = (fn) => {
      tick = fn;
      return { unref: () => {} };
    };
    global.clearInterval = () => {};

    const forwarded = [];
    let stop;
    try {
      stop = startWhatsAppPoller(settings(), quietApp, async (pages) => {
        forwarded.push(pages);
      });
      await tick();
    } finally {
      if (stop) {
        stop();
      }
      global.setInterval = originalSetInterval;
      global.clearInterval = originalClearInterval;
    }

    assert.equal(forwarded.length, 1);
    const pages = forwarded[0];
    assert.ok(pages.length > 1);
    pages.forEach((page, idx) => {
      assert.ok(Buffer.byteLength(page, 'utf8') <= 200);
      assert.ok(page.endsWith(`(${idx + 1}/${pages.length})`));
    });
  });
});
