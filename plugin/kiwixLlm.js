const POLL_INTERVAL_MS = 10 * 1000;
const POLL_TIMEOUT_MS = 10 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function getSettings(settings) {
  return (settings && settings.kiwix_llm) || {};
}

function isEnabled(settings) {
  const kiwix = getSettings(settings);
  return kiwix.enabled === true && typeof kiwix.url === 'string' && kiwix.url.trim().length > 0;
}

function fallbackFromAskEnabled(settings) {
  return isEnabled(settings) && getSettings(settings).fallback_from_ask === true;
}

function baseUrl(settings) {
  return getSettings(settings).url.trim().replace(/\/+$/, '');
}

async function readJson(response) {
  try {
    return await response.json();
  } catch (e) {
    return null;
  }
}

// Submit a prompt to the Kiwix LLM server and poll until ready, error, or timeout.
// Returns the answer string, or throws on failure / timeout.
// options.pollIntervalMs / options.pollTimeoutMs are for tests.
async function askKiwix(question, settings, app, options = {}) {
  if (!isEnabled(settings)) {
    throw new Error('Kiwix LLM server is not configured');
  }

  const pollIntervalMs = Number.isFinite(options.pollIntervalMs)
    ? options.pollIntervalMs
    : POLL_INTERVAL_MS;
  const pollTimeoutMs = Number.isFinite(options.pollTimeoutMs)
    ? options.pollTimeoutMs
    : POLL_TIMEOUT_MS;

  const url = baseUrl(settings);
  const submitResponse = await fetch(`${url}/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: question }),
  });
  const submitBody = await readJson(submitResponse);

  if (submitResponse.status !== 202 || !submitBody || !submitBody.request_id) {
    const detail = (submitBody && submitBody.error) || `HTTP ${submitResponse.status}`;
    throw new Error(`Kiwix LLM submit failed: ${detail}`);
  }

  const { request_id: requestId } = submitBody;
  if (app && app.debug) {
    app.debug(`Kiwix LLM request ${requestId} submitted, polling`);
  }

  const deadline = Date.now() + pollTimeoutMs;
  let waited = false;
  while (Date.now() < deadline) {
    if (waited) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(pollIntervalMs);
    }
    waited = true;

    // eslint-disable-next-line no-await-in-loop
    const pollResponse = await fetch(`${url}/ask/${encodeURIComponent(requestId)}`);
    // eslint-disable-next-line no-await-in-loop
    const pollBody = await readJson(pollResponse);

    if (pollResponse.status === 404) {
      throw new Error('Kiwix LLM request ID was not found');
    }
    if (!pollResponse.ok || !pollBody) {
      throw new Error(`Kiwix LLM poll failed: HTTP ${pollResponse.status}`);
    }

    if (pollBody.status === 'pending') {
      if (app && app.debug) {
        app.debug(`Kiwix LLM request ${requestId} still pending`);
      }
    } else if (pollBody.status === 'ready') {
      if (typeof pollBody.result !== 'string' || !pollBody.result.trim()) {
        throw new Error('Kiwix LLM returned an empty result');
      }
      return pollBody.result.replace(/\s+/g, ' ').trim();
    } else if (pollBody.status === 'error') {
      throw new Error(pollBody.error || 'Kiwix LLM request failed');
    } else {
      throw new Error(`Kiwix LLM unknown status: ${pollBody.status}`);
    }
  }

  throw new Error('Kiwix LLM request timed out after 10 minutes');
}

module.exports = {
  POLL_INTERVAL_MS,
  POLL_TIMEOUT_MS,
  isEnabled,
  fallbackFromAskEnabled,
  askKiwix,
};
