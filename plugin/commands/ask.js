const { randomUUID } = require('node:crypto');

const {
  paginate,
  sendReply,
  replyDestination,
} = require('./askHelpers');
const { fallbackFromAskEnabled, askKiwix } = require('../kiwixLlm');

const DEFAULT_MODEL = 'claude-haiku-4-5';
const API_URL = 'https://api.anthropic.com/v1/messages';
// Fallback title when Claude returns coordinates but no usable name.
const FALLBACK_NOTE_TITLE = 'Ask note';

// Match "Ask <question>" but not "Ask local <question>" (handled by askLocal).
const regex = /^ask\s+(?!local\b)(.+)/i;

function buildPrompt(question) {
  return 'You are answering a question relayed over a low-bandwidth radio mesh '
    + 'network. Respond with a single minified JSON object and nothing else: no '
    + 'markdown, no code fences, and no text outside the JSON. The JSON must have '
    + 'an "answer" field containing a concise, plain-text answer to the question '
    + '(no formatting, get straight to the point). If you cannot answer from your '
    + 'knowledge (or would only be guessing), set "unknown" to true and put a short '
    + 'explanation in "answer". If the answer refers to a specific geographic '
    + 'location (a place, city, port, landmark, etc.), also include a short "name" '
    + 'field for that location (suitable as a map label), plus numeric "latitude" '
    + 'and "longitude" fields with that location\'s coordinates in decimal degrees '
    + '(latitude between -90 and 90, longitude between -180 and 180). If there is '
    + 'no specific location, omit name, latitude, and longitude. '
    + `Question: ${question}`;
}

// Best-effort JSON extraction: parse the whole string, or fall back to the
// first {...} block if the model wrapped it in extra prose or code fences.
function extractJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch (e2) {
        return null;
      }
    }
    return null;
  }
}

function validCoordinate(latitude, longitude) {
  return Number.isFinite(latitude)
    && Number.isFinite(longitude)
    && latitude >= -90 && latitude <= 90
    && longitude >= -180 && longitude <= 180;
}

function looksLikeUnknownAnswer(answer) {
  return /\b(i don'?t know|i do not know|i'?m not sure|unable to (answer|determine|find)|cannot (answer|determine|find)|can'?t (answer|determine|find)|no (information|data) (available|found)|insufficient (information|data)|not enough (information|data))\b/i
    .test(answer || '');
}

function shouldFallbackToKiwix(response) {
  if (!response) {
    return true;
  }
  if (response.unknown === true) {
    return true;
  }
  return looksLikeUnknownAnswer(response.answer);
}

async function askClaudeWithLocationInMind(question, apiKey, model) {
  const prompt = buildPrompt(question);

  const response = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: model || DEFAULT_MODEL,
      max_tokens: 400,
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  if (!response.ok) {
    let detail = '';
    try {
      const errorBody = await response.json();
      detail = errorBody && errorBody.error && errorBody.error.message
        ? `: ${errorBody.error.message}`
        : `: ${JSON.stringify(errorBody)}`;
    } catch (e) {
      // Response body was not JSON; the status code alone will have to do.
    }
    throw new Error(`Claude API returned ${response.status}${detail}`);
  }

  const body = await response.json();
  const text = (body.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join(' ')
    .trim();

  if (!text) {
    throw new Error('Claude returned an empty response');
  }

  const parsed = extractJson(text);
  // Fall back to the raw text if the model didn't return usable JSON, so the
  // user still gets an answer rather than a generic error.
  if (!parsed || typeof parsed.answer !== 'string' || !parsed.answer.trim()) {
    return { answer: text.replace(/\s+/g, ' ').trim() };
  }

  const result = { answer: parsed.answer.replace(/\s+/g, ' ').trim() };
  if (parsed.unknown === true) {
    result.unknown = true;
  }
  const latitude = Number(parsed.latitude);
  const longitude = Number(parsed.longitude);
  if (validCoordinate(latitude, longitude)) {
    result.latitude = latitude;
    result.longitude = longitude;
    if (typeof parsed.name === 'string' && parsed.name.trim()) {
      result.name = parsed.name.replace(/\s+/g, ' ').trim();
    }
  }
  return result;
}

// Create a Signal K note from a located answer. Returns true if the
// note was stored, false if it couldn't be (e.g. no resource provider).
async function addNote(app, title, answer, latitude, longitude) {
  if (!app || !app.resourcesApi || typeof app.resourcesApi.setResource !== 'function') {
    if (app && app.debug) {
      app.debug('Ask: no resources API available, skipping note');
    }
    return false;
  }
  try {
    await app.resourcesApi.setResource('notes', randomUUID(), {
      title: title || FALLBACK_NOTE_TITLE,
      description: answer,
      position: { latitude, longitude },
    });
    return true;
  } catch (e) {
    if (app.error) {
      app.error(`Ask failed to add note: ${e.message}`);
    }
    return false;
  }
}

async function replyWithKiwixFallback(question, settings, device, app, destination, channel) {
  await sendReply(
    device,
    app,
    ['Claude failed, please wait for an offline answer'],
    destination,
    channel,
  );

  try {
    const answer = await askKiwix(question, settings, app);
    return sendReply(device, app, paginate(answer), destination, channel);
  } catch (err) {
    if (app && app.error) {
      app.error(`Ask Kiwix fallback failed: ${err.message}`);
    }
    return sendReply(
      device,
      app,
      ['Unable to reach offline assistant right now'],
      destination,
      channel,
    );
  }
}

module.exports = {
  example: 'Ask <question>',
  // Only accept on the configured channel, never in direct messages, so that
  // strangers can't DM the boat node and burn Claude API tokens.
  accept: (msg) => msg.type !== 'direct' && regex.test(msg.data.trim()),
  handle: async (msg, settings, device, app) => {
    const match = msg.data.trim().match(regex);
    const question = match[1].trim();
    const destination = replyDestination(msg);
    const askSettings = settings.ask || {};
    const apiKey = askSettings.anthropic_api_key;
    const model = askSettings.model;
    const addNotes = askSettings.add_notes === true;
    const canFallback = fallbackFromAskEnabled(settings);

    if (!apiKey) {
      if (canFallback) {
        return replyWithKiwixFallback(
          question,
          settings,
          device,
          app,
          destination,
          msg.channel,
        );
      }
      return sendReply(device, app, ['Ask is not configured (missing Claude API key)'], destination, msg.channel);
    }

    let response;
    try {
      response = await askClaudeWithLocationInMind(question, apiKey, model);
    } catch (err) {
      if (app && app.error) {
        app.error(`Ask command failed: ${err.message}`);
      }
      if (canFallback) {
        return replyWithKiwixFallback(
          question,
          settings,
          device,
          app,
          destination,
          msg.channel,
        );
      }
      return sendReply(device, app, ['Unable to reach Claude right now'], destination, msg.channel);
    }

    if (canFallback && shouldFallbackToKiwix(response)) {
      if (app && app.debug) {
        app.debug('Ask: Claude did not know the answer, falling back to Kiwix LLM');
      }
      return replyWithKiwixFallback(
        question,
        settings,
        device,
        app,
        destination,
        msg.channel,
      );
    }

    let { answer } = response;
    if (addNotes && validCoordinate(response.latitude, response.longitude)) {
      const added = await addNote(
        app,
        response.name,
        answer,
        response.latitude,
        response.longitude,
      );
      if (added) {
        answer = `${answer} - note added`;
      }
    }

    return sendReply(device, app, paginate(answer), destination, msg.channel);
  },
};
