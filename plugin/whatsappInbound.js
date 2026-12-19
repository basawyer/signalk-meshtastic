const { paginate } = require('./commands/askHelpers');

const DEFAULT_POLL_INTERVAL_SECONDS = 120;
const MIN_POLL_INTERVAL_SECONDS = 10;
const MAX_SEEN_IDS = 500;
const OVERVIEW_LIMIT = 20;

function pollIntervalMs(whatsappSettings) {
  const secs = Number(whatsappSettings && whatsappSettings.poll_interval_seconds);
  if (Number.isFinite(secs) && secs >= MIN_POLL_INTERVAL_SECONDS) {
    return secs * 1000;
  }
  return DEFAULT_POLL_INTERVAL_SECONDS * 1000;
}

function forwardingEnabled(whatsappSettings) {
  return Boolean(whatsappSettings)
    && whatsappSettings.forward_incoming === true
    && Boolean(whatsappSettings.url);
}

function chatSuffix(id) {
  const at = typeof id === 'string' ? id.indexOf('@') : -1;
  return at === -1 ? '' : id.slice(at + 1);
}

function chatUser(id) {
  return typeof id === 'string' ? id.split('@')[0] : '';
}

// Only one-to-one chats are forwarded; groups, channels and status updates
// would flood the mesh.
function isDirectChat(id) {
  const suffix = chatSuffix(id);
  return suffix === 'c.us' || suffix === 's.whatsapp.net' || suffix === 'lid';
}

function senderName(payload, fallbackName) {
  // eslint-disable-next-line no-underscore-dangle
  const data = payload._data || {};
  const name = data.pushName
    || data.notifyName
    || (data.Info && data.Info.PushName)
    || payload.notifyName
    || fallbackName;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

function messageText(payload) {
  const body = typeof payload.body === 'string' ? payload.body.replace(/\s+/g, ' ').trim() : '';
  if (payload.hasMedia) {
    return body ? `[media] ${body}` : '[media]';
  }
  return body;
}

function wahaHeaders(whatsappSettings) {
  const headers = {};
  if (whatsappSettings.api_key) {
    headers['X-Api-Key'] = whatsappSettings.api_key;
  }
  return headers;
}

// Hidden "@lid" sender ids carry no phone number; ask WAHA for the mapping so
// the crew can reply with "Message <number> <text>".
async function resolvePhoneNumber(from, whatsappSettings) {
  if (chatSuffix(from) !== 'lid') {
    return chatUser(from);
  }
  const baseUrl = whatsappSettings.url.replace(/\/+$/, '');
  const session = encodeURIComponent(whatsappSettings.session || 'default');
  try {
    const response = await fetch(
      `${baseUrl}/api/${session}/lids/${encodeURIComponent(chatUser(from))}`,
      { headers: wahaHeaders(whatsappSettings) },
    );
    if (!response.ok) {
      return null;
    }
    const mapping = await response.json();
    return mapping && typeof mapping.pn === 'string' ? chatUser(mapping.pn) : null;
  } catch (e) {
    return null;
  }
}

async function formatIncoming(payload, whatsappSettings, fallbackName) {
  const text = messageText(payload);
  if (!text) {
    return null;
  }
  const number = await resolvePhoneNumber(payload.from, whatsappSettings);
  const name = senderName(payload, fallbackName);
  let sender;
  if (number && name) {
    sender = `+${number} (${name})`;
  } else if (number) {
    sender = `+${number}`;
  } else {
    sender = name || 'unknown';
  }
  return `WA ${sender}: ${text}`;
}

async function fetchChatsOverview(whatsappSettings) {
  const baseUrl = whatsappSettings.url.replace(/\/+$/, '');
  const session = encodeURIComponent(whatsappSettings.session || 'default');
  const url = `${baseUrl}/api/${session}/chats/overview?limit=${OVERVIEW_LIMIT}`;
  const response = await fetch(url, { headers: wahaHeaders(whatsappSettings) });
  if (!response.ok) {
    throw new Error(`WAHA overview returned ${response.status}`);
  }
  const chats = await response.json();
  return Array.isArray(chats) ? chats : [];
}

function recordSeen(seenIds, id) {
  if (!id) {
    return;
  }
  seenIds.add(id);
  if (seenIds.size > MAX_SEEN_IDS) {
    seenIds.delete(seenIds.values().next().value);
  }
}

// Polls WAHA on a fixed interval for new incoming direct messages and calls
// `forward(pages)` for each one. Returns a function that stops polling.
function startWhatsAppPoller(whatsappSettings, app, forward) {
  const seenIds = new Set();
  const startedAt = Math.floor(Date.now() / 1000);
  const intervalMs = pollIntervalMs(whatsappSettings);
  let polling = false;
  let stopped = false;

  async function pollOnce() {
    if (polling || stopped) {
      return;
    }
    polling = true;
    try {
      const chats = await fetchChatsOverview(whatsappSettings);
      const pending = [];

      chats.forEach((chat) => {
        if (!chat || !isDirectChat(chat.id) || !chat.lastMessage) {
          return;
        }
        const msg = chat.lastMessage;
        if (msg.fromMe === true) {
          return;
        }
        if (msg.id && seenIds.has(msg.id)) {
          return;
        }
        if (Number.isFinite(msg.timestamp) && msg.timestamp < startedAt) {
          recordSeen(seenIds, msg.id);
          return;
        }
        recordSeen(seenIds, msg.id);
        pending.push({
          msg: { ...msg, from: msg.from || chat.id },
          chatName: chat.name,
        });
      });

      pending.sort((a, b) => (a.msg.timestamp || 0) - (b.msg.timestamp || 0));

      for (let i = 0; i < pending.length; i += 1) {
        if (stopped) {
          break;
        }
        // eslint-disable-next-line no-await-in-loop
        const text = await formatIncoming(pending[i].msg, whatsappSettings, pending[i].chatName);
        if (text) {
          // eslint-disable-next-line no-await-in-loop
          await forward(paginate(text));
        }
      }
    } catch (err) {
      app.error(`WhatsApp poll failed: ${err.message}`);
    } finally {
      polling = false;
    }
  }

  app.debug(`WhatsApp inbound polling started (every ${intervalMs / 1000}s)`);
  const timer = setInterval(pollOnce, intervalMs);
  if (timer.unref) {
    timer.unref();
  }

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

module.exports = {
  DEFAULT_POLL_INTERVAL_SECONDS,
  pollIntervalMs,
  forwardingEnabled,
  isDirectChat,
  formatIncoming,
  startWhatsAppPoller,
};
