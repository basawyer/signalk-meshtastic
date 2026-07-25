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

// Send one or more pages as channel broadcasts, one at a time so they arrive
// in order. wantAck is false: broadcast ACKs need a neighbor rebroadcast and
// often fail with MAX_RETRANSMIT (especially with CLIENT_MUTE nodes) even when
// the text was delivered.
async function sendReply(device, app, pages, destination, channel) {
  for (let i = 0; i < pages.length; i += 1) {
    try {
      if (app && app.debug) {
        app.debug(`Ask reply page ${i + 1}/${pages.length} -> ${destination} channel ${channel}`);
      }
      // eslint-disable-next-line no-await-in-loop
      await device.sendText(pages[i], destination, false, channel);
    } catch (e) {
      const reason = (e && e.message)
        || (e && Number.isInteger(e.error) ? `routing error ${e.error}` : undefined);
      if (app && app.debug) {
        app.debug(`Ask reply page ${i + 1}/${pages.length} send failed${reason ? `: ${reason}` : ''}`);
      }
    }
  }
}

module.exports = {
  MAX_MESSAGE_BYTES,
  replyDestination,
  replyChannel,
  paginate,
  sendReply,
};
