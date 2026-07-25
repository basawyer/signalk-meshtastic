const KNOTS_PER_MS = 1.94384;

function readValue(app, path) {
  const data = app.getSelfPath(path);
  if (data === undefined || data === null) {
    return undefined;
  }
  if (typeof data === 'object' && 'value' in data) {
    return data.value;
  }
  return data;
}

function fmt(value, digits = 1) {
  if (!Number.isFinite(value)) {
    return null;
  }
  return value.toFixed(digits);
}

function radiansToDegrees(value) {
  if (!Number.isFinite(value)) {
    return null;
  }
  const degrees = value * (180 / Math.PI);
  return Math.round((((degrees % 360) + 360) % 360));
}

// Channel broadcasts with wantAck are unreliable: Meshtastic only gets an
// "implicit ACK" if a neighbor rebroadcasts the packet. Crew nodes on
// CLIENT_MUTE never rebroadcast, so wantAck broadcasts often fail with
// MAX_RETRANSMIT even when the text was delivered. Reply as a DM to the
// requester instead (still only *accept* the command on the configured
// channel) so we get a real unicast ACK.
async function sendReply(device, app, text, destination) {
  try {
    await device.sendText(text, destination, true, false);
  } catch (e) {
    const reason = (e && e.message)
      || (e && Number.isInteger(e.error) ? `routing error ${e.error}` : undefined);
    if (app && app.debug) {
      app.debug(`Boat info reply not acked${reason ? `: ${reason}` : ''}`);
    }
  }
}

function buildStatus(app, settings) {
  const batteryId = (settings.boat_info && settings.boat_info.battery) || 'house';

  let header = 'Boat status';
  const name = readValue(app, 'name');
  if (typeof name === 'string' && name.length) {
    header = `${name} Status:`;
  }
  const lines = [header];

  const voltage = readValue(app, `electrical.batteries.${batteryId}.voltage`);
  const soc = readValue(app, `electrical.batteries.${batteryId}.capacity.stateOfCharge`);
  const current = readValue(app, `electrical.batteries.${batteryId}.current`);
  if ([voltage, soc, current].some(Number.isFinite)) {
    const parts = [`Battery: ${fmt(voltage, 1) || '?'}V`];
    if (Number.isFinite(soc)) {
      parts.push(`${fmt(soc * 100, 0)}%`);
    }
    if (Number.isFinite(current)) {
      parts.push(`${fmt(current, 1)}A`);
    }
    lines.push(parts.join(' '));
  }

  const depth = readValue(app, 'environment.depth.belowTransducer')
    || readValue(app, 'environment.depth.belowKeel')
    || readValue(app, 'environment.depth.belowSurface');
  if (Number.isFinite(depth)) {
    lines.push(`Depth: ${fmt(depth, 1)}m`);
  }

  const windSpeed = readValue(app, 'environment.wind.speedApparent');
  const windAngle = readValue(app, 'environment.wind.angleApparent');
  if (Number.isFinite(windSpeed) || Number.isFinite(windAngle)) {
    const speed = Number.isFinite(windSpeed) ? fmt(windSpeed * KNOTS_PER_MS, 0) : '?';
    const angle = radiansToDegrees(windAngle);
    lines.push(`Wind: ${speed}kn${angle !== null ? ` @${angle}` : ''}`);
  }

  const waterTemp = readValue(app, 'environment.water.temperature');
  if (Number.isFinite(waterTemp)) {
    lines.push(`Water: ${fmt(waterTemp - 273.15, 1)}C`);
  }

  const sog = readValue(app, 'navigation.speedOverGround');
  if (Number.isFinite(sog)) {
    lines.push(`SOG: ${fmt(sog * KNOTS_PER_MS, 1)}kn`);
  }

  if (lines.length === 1) {
    lines.push('No live data available');
  }

  return lines.join('\n');
}

module.exports = {
  example: 'Boat info',
  // Only accept on the configured channel, never in direct messages.
  accept: (msg) => (msg.type !== 'direct' && msg.data.trim().toLowerCase() === 'boat info'),
  handle: (msg, settings, device, app) => {
    const status = buildStatus(app, settings);
    // Always DM the requester — more reliable than channel broadcast ACK.
    return sendReply(device, app, status, msg.from);
  },
};
