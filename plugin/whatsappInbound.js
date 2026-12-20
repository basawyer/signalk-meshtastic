const { paginate } = require('./commands/askHelpers');

const DEFAULT_POLL_INTERVAL_SECONDS = 120;
const MIN_POLL_INTERVAL_SECONDS = 10;
const MAX_SEEN_IDS = 500;
const OVERVIEW_LIMIT = 20;
const HISTORY_PAGE_SIZE = 100;
const MAX_HISTORY_PAGES = 5;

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

// The overview only carries each chat's latest message, so read the chat itself
// to get everything that arrived since the previous poll.
async function fetchChatMessages(chatId, since, whatsappSettings) {
  const baseUrl = whatsappSettings.url.replace(/\/+$/, '');
  const session = encodeURIComponent(whatsappSettings.session || 'default');
  const messages = [];
  for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
    const query = new URLSearchParams({
      limit: HISTORY_PAGE_SIZE,
      offset: page * HISTORY_PAGE_SIZE,
      downloadMedia: false,
      'filter.timestamp.gte': since,
    });
    const url = `${baseUrl}/api/${session}/chats/${encodeURIComponent(chatId)}/messages?${query}`;
    // eslint-disable-next-line no-await-in-loop
    const response = await fetch(url, { headers: wahaHeaders(whatsappSettings) });
    if (!response.ok) {
      throw new Error(`WAHA messages returned ${response.status}`);
    }
    // eslint-disable-next-line no-await-in-loop
    const batch = await response.json();
    if (!Array.isArray(batch)) {
      throw new Error('WAHA messages returned an unexpected response');
    }
    messages.push(...batch);
    if (batch.length < HISTORY_PAGE_SIZE) {
      break;
    }
  }
  return messages;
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
  // Per chat: the newest message already handled, as { id, timestamp }
  const handled = new Map();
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

      for (let i = 0; i < chats.length; i += 1) {
        const chat = chats[i];
        const last = chat && chat.lastMessage;
        const previous = chat && handled.get(chat.id);
        // Our own message being the latest doesn't mean there is nothing new:
        // incoming ones may precede it, so fromMe is only checked per message.
        if (last && isDirectChat(chat.id)
          && !(Number.isFinite(last.timestamp) && last.timestamp < startedAt)
          && !(previous && previous.id === last.id)) {
          const since = previous ? previous.timestamp : startedAt;
          let messages;
          try {
            // eslint-disable-next-line no-await-in-loop
            messages = await fetchChatMessages(chat.id, since, whatsappSettings);
            const newest = messages.reduce(
              (max, msg) => Math.max(max, msg.timestamp || 0),
              Math.max(since, last.timestamp || 0),
            );
            handled.set(chat.id, { id: last.id, timestamp: newest });
          } catch (err) {
            // Forward what we have; the chat stays unhandled so the next poll
            // retries and picks up the rest.
            app.error(`Failed to read WhatsApp chat history: ${err.message}`);
            messages = [];
          }

          [...messages, last].forEach((msg) => {
            if (msg.fromMe === true || (msg.id && seenIds.has(msg.id))) {
              return;
            }
            if (Number.isFinite(msg.timestamp) && msg.timestamp < since) {
              return;
            }
            recordSeen(seenIds, msg.id);
            pending.push({
              msg: { ...msg, from: msg.from || chat.id },
              chatName: chat.name,
            });
          });
        }
      }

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
