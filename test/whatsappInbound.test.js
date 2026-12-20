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

// Serves the chats overview, and each chat's history (defaulting to its last message).
function fakeWaha(overview, histories = {}) {
  return async (url) => {
    const match = new URL(url).pathname.match(/\/chats\/([^/]+)\/messages$/);
    if (!match) {
      return { ok: true, json: async () => overview };
    }
    const id = decodeURIComponent(match[1]);
    const history = histories[id]
      || overview.filter((c) => c.id === id).map((c) => c.lastMessage);
    return { ok: true, json: async () => history };
  };
}

// Runs the poller with a manual tick so tests don't wait for the interval.
async function withPoller(run) {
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
      forwarded.push(...pages);
    });
    await run(tick, forwarded);
  } finally {
    if (stop) {
      stop();
    }
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
  }
}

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

    const waha = fakeWaha(overview);
    const capturedUrls = [];
    let capturedHeaders;
    global.fetch = async (url, options) => {
      capturedUrls.push(url);
      capturedHeaders = options.headers;
      return waha(url);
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

    assert.equal(capturedUrls[0], 'http://waha.local:3000/api/default/chats/overview?limit=20');
    // Unchanged, old and group chats don't need their history read
    assert.equal(capturedUrls.filter((url) => url.includes('/messages?')).length, 2);
    assert.equal(capturedHeaders['X-Api-Key'], 'key');
    assert.deepEqual(forwarded, [['WA +15551234567 (Alice): Are you back for dinner?']]);
  });

  it('forwards every message received between polls, oldest first', async () => {
    const { id } = chat();
    const now = Math.floor(Date.now() / 1000) + 5;
    const msg = (n, overrides = {}) => chat({}, {
      id: `m${n}`, body: `msg ${n}`, timestamp: now + n, ...overrides,
    }).lastMessage;
    const texts = (...ns) => ns.map((n) => `WA +15551234567 (Alice): msg ${n}`);

    await withPoller(async (tick, forwarded) => {
      const old = msg(0, { timestamp: now - 600 });
      global.fetch = fakeWaha([chat({}, msg(3))], { [id]: [msg(3), msg(2), msg(1), old] });
      await tick();
      assert.deepEqual(forwarded, texts(1, 2, 3));

      // Two more, the first in the same second as the last one handled, and
      // then our own reply as the chat's latest message.
      const same = msg(4, { timestamp: now + 3 });
      const reply = msg(6, { fromMe: true });
      global.fetch = fakeWaha([chat({}, reply)], { [id]: [reply, msg(5), same, msg(3)] });
      await tick();
      assert.deepEqual(forwarded, texts(1, 2, 3, 4, 5));
    });
  });

  it('forwards the last message when history fails and recovers the rest later', async () => {
    const now = Math.floor(Date.now() / 1000) + 5;
    const first = chat({}, { id: 'm1', body: 'first', timestamp: now }).lastMessage;
    const second = chat({}, { id: 'm2', body: 'second', timestamp: now + 1 }).lastMessage;
    const waha = fakeWaha([chat({}, second)], { [chat().id]: [second, first] });

    await withPoller(async (tick, forwarded) => {
      global.fetch = async (url) => (
        url.includes('/messages?') ? { ok: false, status: 500 } : waha(url)
      );
      await tick();
      assert.deepEqual(forwarded, ['WA +15551234567 (Alice): second']);

      global.fetch = waha;
      await tick();
      await tick();
      assert.deepEqual(forwarded, [
        'WA +15551234567 (Alice): second',
        'WA +15551234567 (Alice): first',
      ]);
    });
  });

  it('paginates long incoming WhatsApp messages over 200 bytes', async () => {
    const longBody = 'word '.repeat(60).trim();
    global.fetch = fakeWaha([chat({}, { id: 'long_1', body: longBody })]);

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
