// Shared Meshtastic reply helpers used by Ask / Ask local.

// Maximum size of a single Meshtastic text message we send.
const MAX_MESSAGE_BYTES = 200;
// Bytes reserved on each page for the " (i/n)" pagination marker.
const MARKER_RESERVE_BYTES = 8;
// Bytes of the ellipsis appended when the answer is truncated past MAX_PAGES.
const ELLIPSIS = '…';
const ELLIPSIS_BYTES = Buffer.byteLength(ELLIPSIS, 'utf8');
// Cap on how many messages a single answer may span, to avoid flooding the mesh.
const MAX_PAGES = 5;

function replyDestination() {
  // Always reply on the channel as a broadcast — no DMs.
  return 'broadcast';
}

// Use the same channel index the command arrived on (PSK / encryption).
function replyChannel(message) {
  return Number.isInteger(message.channel) ? message.channel : 0;
}

function byteLength(str) {
  return Buffer.byteLength(str, 'utf8');
}

// Truncate a string to at most maxBytes UTF-8 bytes without leaving a
// partially-encoded multi-byte character at the end.
function truncateToBytes(str, maxBytes) {
  const buffer = Buffer.from(str, 'utf8');
  if (buffer.length <= maxBytes) {
    return str;
  }
  let end = maxBytes;
  // Back off if we landed in the middle of a multi-byte sequence.
  // UTF-8 continuation bytes fall in the range 0x80-0xBF.
  while (end > 0 && buffer[end] >= 0x80 && buffer[end] <= 0xbf) {
    end -= 1;
  }
  return buffer.toString('utf8', 0, end);
}

// Split text into chunks no larger than maxBytes UTF-8 bytes, preferring to
// break on word boundaries and only hard-splitting words that are themselves
// too long to fit in a single chunk.
function splitIntoChunks(text, maxBytes) {
  const words = text.split(/\s+/).filter(Boolean);
  const chunks = [];
  let current = '';

  const flush = () => {
    if (current) {
      chunks.push(current);
      current = '';
    }
  };

  words.forEach((word) => {
    const candidate = current ? `${current} ${word}` : word;
    if (byteLength(candidate) <= maxBytes) {
      current = candidate;
      return;
    }
    flush();
    if (byteLength(word) <= maxBytes) {
      current = word;
      return;
    }
    // A single word longer than a whole chunk: hard-split it by bytes.
    let rest = word;
    while (byteLength(rest) > maxBytes) {
      const head = truncateToBytes(rest, maxBytes);
      chunks.push(head);
      rest = rest.slice(head.length);
    }
    current = rest;
  });

  flush();
  return chunks;
}

// Turn an answer into an ordered list of message strings, each <= MAX_MESSAGE_BYTES.
// Answers that fit in one message are returned unmarked; longer answers are
// paginated with a " (i/n)" suffix and truncated with an ellipsis past MAX_PAGES.
function paginate(text) {
  if (byteLength(text) <= MAX_MESSAGE_BYTES) {
    return [text];
  }

  const contentBudget = MAX_MESSAGE_BYTES - MARKER_RESERVE_BYTES;
  let chunks = splitIntoChunks(text, contentBudget);

  if (chunks.length > MAX_PAGES) {
    chunks = chunks.slice(0, MAX_PAGES);
    const last = chunks[MAX_PAGES - 1];
    chunks[MAX_PAGES - 1] = truncateToBytes(last, contentBudget - ELLIPSIS_BYTES) + ELLIPSIS;
  }

  const total = chunks.length;
  return chunks.map((chunk, index) => `${chunk} (${index + 1}/${total})`);
}

// Routing errors that mean "no mesh ACK heard" rather than "radio refused to send".
// @meshtastic/core always awaits a routing ACK via its queue, even when wantAck is
// false — broadcasts often never get one (especially with CLIENT_MUTE neighbors).
const BENIGN_BROADCAST_ERRORS = new Set([
  3, // TIMEOUT
  5, // MAX_RETRANSMIT
]);

function routingErrorLabel(error) {
  if (error === 3) return 'TIMEOUT';
  if (error === 5) return 'MAX_RETRANSMIT';
  if (Number.isInteger(error)) return `routing error ${error}`;
  return undefined;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Broadcast text on a channel without blocking on mesh ACK.
// The library still waits internally for an ACK; we only wait long enough for
// the packet to be written to the device (~processQueue), then move on.
async function sendChannelBroadcast(device, app, text, channel, label = 'Broadcast') {
  if (app && app.debug) {
    app.debug(`${label} -> broadcast channel ${channel}`);
  }
  const pending = device.sendText(text, 'broadcast', false, channel);
  pending.catch((e) => {
    const code = e && e.error;
    if (BENIGN_BROADCAST_ERRORS.has(code)) {
      if (app && app.debug) {
        app.debug(`${label}: no mesh ACK (${routingErrorLabel(code)}); packet was still handed to the radio`);
      }
      return;
    }
    const reason = (e && e.message) || routingErrorLabel(code);
    if (app && app.debug) {
      app.debug(`${label} send failed${reason ? `: ${reason}` : ''}`);
    } else if (app && app.error) {
      app.error(`${label} send failed${reason ? `: ${reason}` : ''}`);
    }
  });
  await Promise.race([
    pending.then(() => {}).catch(() => {}),
    sleep(750),
  ]);
}

// Send one or more pages as channel broadcasts, one at a time so they arrive
// in order. Does not wait for mesh ACK (see sendChannelBroadcast).
async function sendReply(device, app, pages, destination, channel) {
  for (let i = 0; i < pages.length; i += 1) {
    // destination is always 'broadcast' for channel-only replies
    // eslint-disable-next-line no-await-in-loop
    await sendChannelBroadcast(
      device,
      app,
      pages[i],
      channel,
      `Ask reply page ${i + 1}/${pages.length}`,
    );
  }
}

module.exports = {
  MAX_MESSAGE_BYTES,
  replyDestination,
  replyChannel,
  paginate,
  sendReply,
  sendChannelBroadcast,
};
