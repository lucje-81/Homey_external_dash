// A small Google Cast sender: plays a video address on a Cast device (a TV with Google Cast built in) in its Default
// Media Receiver, as a live stream, and stops it again. No library: the Cast protocol is TLS on port 8009 with
// length-prefixed protobuf messages (CastMessage) carrying JSON; only the fields used here are written and read.

'use strict';

const tls = require('node:tls');

const DEFAULT_MEDIA_RECEIVER = 'CC1AD845';
const NS = {
  connection: 'urn:x-cast:com.google.cast.tp.connection',
  heartbeat: 'urn:x-cast:com.google.cast.tp.heartbeat',
  receiver: 'urn:x-cast:com.google.cast.receiver',
  media: 'urn:x-cast:com.google.cast.media',
};

// ---- CastMessage: 1 protocol_version (varint 0), 2 source_id, 3 destination_id, 4 namespace, 5 payload_type
// (varint 0 = string), 6 payload_utf8 ----
function varint(n) {
  const out = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return Buffer.from(out);
}
const stringField = (field, text) => {
  const bytes = Buffer.from(text, 'utf8');
  return Buffer.concat([Buffer.from([(field << 3) | 2]), varint(bytes.length), bytes]);
};

function encode(source, destination, namespace, payload) {
  const body = Buffer.concat([
    Buffer.from([0x08, 0x00]),
    stringField(2, source),
    stringField(3, destination),
    stringField(4, namespace),
    Buffer.from([0x28, 0x00]),
    stringField(6, JSON.stringify(payload)),
  ]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

function decode(body) {
  const message = {};
  let i = 0;
  const readVarint = () => {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = body[i++];
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
      shift += 7;
    }
  };
  while (i < body.length) {
    const tag = readVarint();
    const field = tag >>> 3;
    const type = tag & 7;
    if (type === 0) {
      readVarint();
    } else if (type === 2) {
      const length = readVarint();
      const text = body.subarray(i, i + length).toString('utf8');
      i += length;
      if (field === 2) message.source = text;
      else if (field === 3) message.destination = text;
      else if (field === 4) message.namespace = text;
      else if (field === 6) message.payload = text;
    } else {
      break; // nothing else is used (binary payloads)
    }
  }
  try {
    message.data = JSON.parse(message.payload ?? 'null');
  } catch {
    message.data = null;
  }
  return message;
}

// One connection to a Cast device
function connect(host, { timeout = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port: 8009, rejectUnauthorized: false, timeout });
    let buffer = Buffer.alloc(0);
    let requestId = 0;
    const waiting = new Map(); // requestId -> { resolve, reject, timer }
    const listeners = new Set();
    let heartbeat = null;

    const send = (destination, namespace, payload) => socket.write(encode('sender-0', destination, namespace, payload));
    const request = (destination, namespace, payload, wait = timeout) => new Promise((done, fail) => {
      const id = ++requestId;
      const timer = setTimeout(() => {
        waiting.delete(id);
        fail(new Error(`geen antwoord op ${payload.type}`));
      }, wait);
      waiting.set(id, { resolve: done, reject: fail, timer });
      send(destination, namespace, { ...payload, requestId: id });
    });
    const close = () => {
      clearInterval(heartbeat);
      for (const { reject: fail, timer } of waiting.values()) {
        clearTimeout(timer);
        fail(new Error('verbinding gesloten'));
      }
      waiting.clear();
      socket.destroy();
    };

    socket.on('secureConnect', () => {
      socket.setTimeout(0);
      send('receiver-0', NS.connection, { type: 'CONNECT' });
      heartbeat = setInterval(() => send('receiver-0', NS.heartbeat, { type: 'PING' }), 5000);
      resolve({ send, request, close, onMessage: (fn) => listeners.add(fn) });
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < 4 + length) break;
        const message = decode(buffer.subarray(4, 4 + length));
        buffer = buffer.subarray(4 + length);
        if (message.namespace === NS.heartbeat && message.data?.type === 'PING') {
          send(message.source ?? 'receiver-0', NS.heartbeat, { type: 'PONG' });
          continue;
        }
        const id = message.data?.requestId;
        if (id && waiting.has(id)) {
          const { resolve: done, timer } = waiting.get(id);
          clearTimeout(timer);
          waiting.delete(id);
          done(message.data);
        }
        for (const fn of listeners) fn(message);
      }
    });
    socket.on('timeout', () => {
      socket.destroy(new Error('geen verbinding'));
    });
    socket.on('error', (error) => {
      close();
      reject(error);
    });
    socket.on('close', close);
  });
}

// Plays `url` on the Cast device at `host`; resolves with a stop() once it plays (or fails with the reason)
async function castLive(host, url, { title = 'Camera', contentType = 'video/mp4', report = () => {} } = {}) {
  const device = await connect(host);
  // what the player does: playing, buffering, or stopped with a reason (an error says the stream did not play)
  let last = '';
  device.onMessage((message) => {
    if (message.namespace !== NS.media) return;
    const data = message.data ?? {};
    if (data.type === 'LOAD_FAILED' || data.type === 'LOAD_CANCELLED' || data.type === 'INVALID_REQUEST' || data.type === 'ERROR') {
      // all it says, for finding out why a stream does not play
      report(JSON.stringify(data).slice(0, 300));
      return;
    }
    for (const status of data.status ?? []) {
      const video = status.media?.tracks?.find((t) => t.type === 'VIDEO');
      const text = [status.playerState, status.idleReason, status.extendedStatus?.playerState, video ? `${video.name ?? ''} ${video.trackContentType ?? ''}`.trim() : ''].filter(Boolean).join(' ');
      if (text && text !== last) {
        last = text;
        report(text);
      }
    }
  });
  try {
    const status = await device.request('receiver-0', NS.receiver, { type: 'LAUNCH', appId: DEFAULT_MEDIA_RECEIVER }, 20000);
    const app = status?.status?.applications?.find((a) => a.appId === DEFAULT_MEDIA_RECEIVER);
    if (!app) throw new Error(status?.reason || status?.type || 'ontvanger startte niet');
    device.send(app.transportId, NS.connection, { type: 'CONNECT' });
    const loaded = await device.request(app.transportId, NS.media, {
      type: 'LOAD',
      autoplay: true,
      currentTime: 0,
      media: {
        contentId: url,
        contentType,
        streamType: 'LIVE',
        metadata: { metadataType: 0, title },
        // go2rtc's HLS has MPEG-TS segments (its default), which is also what the player expects without a hint
      },
    }, 20000);
    report(`aanvaard: ${loaded?.type}`);
    if (loaded?.type !== 'MEDIA_STATUS') throw new Error(loaded?.detailedErrorCode ? `${loaded.type} (${loaded.detailedErrorCode})` : loaded?.type || 'laden mislukt');
    return {
      stop: async () => {
        await device.request('receiver-0', NS.receiver, { type: 'STOP', sessionId: app.sessionId }, 5000).catch(() => {});
        device.close();
      },
    };
  } catch (error) {
    device.close();
    throw error;
  }
}

module.exports = { castLive, encode, decode };
