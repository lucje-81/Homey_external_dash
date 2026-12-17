// Live camera (device_camera_live). Homey Pro converts the camera's stream (RTSP, HLS, …) to WebRTC with go2rtc, or the
// camera's app hands the offer on to a camera that speaks WebRTC itself (Google Nest), so the browser plays it
// directly: it sends a WebRTC offer to the Homey and keeps the stream alive. The stream stops while the page is hidden
// and starts again when it is shown.
// The offer is the Homey app's: audio, video, then a data channel unless the camera's app said it can't take one. Nest
// refuses any other order ("Offer must contain each of audio, video and application m lines in that order"); go2rtc
// ignores the data channel.
// Every widget showing the same camera video shares one stream. A new stream only starts at the camera's next keyframe,
// which can take seconds (the camera ignores the browser's requests for one), so a second widget for a camera that is
// already live (a highlight's copy, when this screen's dashboard has the camera too) plays at once instead of standing
// still on the snapshot.

import { findDevice, setCapability, watchDevice } from '../devices.js';
import { el, note } from '../dom.js';
import { CLOSE_ICON, COLLAPSE_ICON, EXPAND_ICON } from '../icons.js';
import { t } from '../i18n.js';
import { state } from '../state.js';
import { applyCameraLayout, cameraStreams, widgetLayout } from '../widget-layout.js';

const KEEP_ALIVE = 30_000; // Homey drops a stream after two minutes without one.
const RETRY = 10_000;

// video id → shared stream, while any widget shows it.
const streams = new Map();

function iceGathered(pc, timeout) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && done();
    pc.addEventListener('icegatheringstatechange', check);
    setTimeout(done, timeout);
  });
}

// Whether the offer gets a data channel: yes, unless the camera's app created the video with dataChannel: false.
async function wantsDataChannel(videoId) {
  const videos = await state.client.api('GET', '/api/manager/videos/video').catch(() => null);
  const video = Object.values(videos ?? {}).find((candidate) => candidate.id === videoId);
  return video?.options?.dataChannel !== false;
}

// Where a camera's stream comes from: Homey's video (its app's stream, through Homey's go2rtc), or a stream of the
// dashboard's own go2rtc (camera-streams.js; chosen per widget: Edit widget → Picture → Stream) for a camera whose
// stream through Homey lacks sound. Each gives an answer to the browser's offer, and Homey's wants a keep-alive.
function homeySource(videoId) {
  const api = (path, payload) => state.client.api('POST', `/api/manager/videos/video/${videoId}${path}`, payload);
  return {
    key: videoId,
    dataChannel: () => wantsDataChannel(videoId),
    offer: (sdp) => api('/offer', { offer: sdp }),
    keepAlive: (streamId) => api('/keep-alive', { streamId }),
  };
}

function go2rtcSource(name) {
  return {
    key: `go2rtc:${name}`,
    dataChannel: async () => false,
    offer: (sdp, talk) => state.client.api('POST', `/local/camera-streams/${encodeURIComponent(name)}/offer`, { offer: sdp, talk: talk === true }),
    keepAlive: null,
  };
}

// The stream of one camera video: { stream, status } for its widgets, where status is '' once frames arrive, else
// what to show instead of "Live". subscribe(fn) calls fn with it on every change and returns an unsubscribe; the stream
// runs while anyone is subscribed.
function liveStream(source) {
  if (streams.has(source.key)) return streams.get(source.key);
  const listeners = new Set();
  const shared = { stream: null, status: 'Connecting…' };
  let pc = null;
  let keepAlive = null;
  let retry = null;
  const dataChannel = source.dataChannel();
  const emit = () => listeners.forEach((listener) => listener(shared));
  const showStatus = (text) => {
    shared.status = text;
    emit();
  };

  function stop() {
    clearInterval(keepAlive);
    clearTimeout(retry);
    pc?.close();
    pc = null;
    shared.stream = null;
  }

  function retryLater(message) {
    stop();
    showStatus(message);
    if (listeners.size > 0 && document.visibilityState === 'visible') retry = setTimeout(start, RETRY);
  }

  async function start() {
    stop();
    showStatus('Connecting…');
    const connection = new RTCPeerConnection();
    pc = connection;
    connection.addTransceiver('audio', { direction: 'recvonly' });
    connection.addTransceiver('video', { direction: 'recvonly' });
    connection.addEventListener('track', (event) => {
      if (pc !== connection) return;
      const stream = shared.stream ?? event.streams[0] ?? new MediaStream();
      if (!stream.getTracks().includes(event.track)) stream.addTrack(event.track);
      shared.stream = stream;
      // A remote track stays muted until its first packets arrive, which is when there is something to show.
      if (event.track.kind === 'video') {
        const live = () => pc === connection && shared.status !== '' && showStatus('');
        event.track.addEventListener('unmute', live);
        if (!event.track.muted) live();
      }
      emit();
    });
    connection.addEventListener('connectionstatechange', () => {
      if (pc !== connection) return;
      if (connection.connectionState === 'failed' || connection.connectionState === 'disconnected') retryLater('Reconnecting…');
    });
    try {
      const withDataChannel = await dataChannel;
      if (pc !== connection) return;
      if (withDataChannel) connection.createDataChannel('data');
      await connection.setLocalDescription(await connection.createOffer());
      await iceGathered(connection, 3000);
      const { answerSdp, streamId } = await source.offer(connection.localDescription.sdp);
      if (pc !== connection) return;
      await connection.setRemoteDescription({ type: 'answer', sdp: answerSdp });
      shared.audioLine = audioLine(answerSdp);
      if (streamId && source.keepAlive) keepAlive = setInterval(() => source.keepAlive(streamId).catch(() => {}), KEEP_ALIVE);
    } catch (error) {
      if (pc === connection) retryLater(`No live video: ${error.message}`);
    }
  }

  const onVisibility = () => {
    if (document.visibilityState === 'visible') start();
    else stop();
  };

  shared.subscribe = (listener) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      document.addEventListener('visibilitychange', onVisibility);
      start();
    } else {
      listener(shared);
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
      streams.delete(source.key);
    };
  };
  // After an error, a tap on the status tries again.
  shared.retry = () => {
    if (shared.status !== '') start();
  };
  // Whether sound comes in: Homey's answer has an audio line the camera sends on, and audio bytes arrive
  shared.soundCheck = async () => {
    const line = shared.audioLine;
    let bytes = 0;
    const stats = await pc?.getStats().catch(() => null);
    stats?.forEach((report) => {
      if (report.type === 'inbound-rtp' && (report.kind === 'audio' || report.mediaType === 'audio')) bytes += report.bytesReceived ?? 0;
    });
    console.info('Camera sound:', { line, bytes });
    if (!line || !line.sends) return 'none';
    return bytes > 0 ? 'ok' : 'silent';
  };
  // A widget saw a frame; covers browsers that don't report the track unmuting.
  shared.playing = () => {
    if (pc != null && shared.status === 'Connecting…') showStatus('');
  };
  streams.set(source.key, shared);
  return shared;
}

// The audio line of Homey's answer: whether the camera sends sound on it, and with which codecs
function audioLine(sdp) {
  const part = String(sdp ?? '').split(/\r?\nm=/).find((p) => p.startsWith('audio'));
  if (!part) return null;
  const port = Number(part.split(' ')[1]);
  const direction = (part.match(/a=(sendrecv|sendonly|recvonly|inactive)/) ?? [])[1] ?? 'sendrecv';
  const codecs = [...part.matchAll(/a=rtpmap:\d+ ([\w-]+)\//g)].map((m) => m[1]);
  return { sends: port !== 0 && (direction === 'sendrecv' || direction === 'sendonly'), direction, codecs };
}

// ---- Talking: the microphone of this screen to the camera (a doorbell's speaker) ----
// A connection of its own, started when "Talk" is tapped and closed again when it is tapped off (or after a few
// minutes, or when the page is hidden): the picture keeps playing, and a doorbell's button works again once it is off
// (a Reolink doorbell ignores its button while someone talks back). It works only when the camera's app gives Homey a
// stream that can take sound back (go2rtc: RTSP/ONVIF backchannel), and only over https (the browser's microphone).
const TALK_LIMIT = 3 * 60_000;
export const canTalk = () => window.isSecureContext === true && typeof navigator.mediaDevices?.getUserMedia === 'function';

async function startTalking(source) {
  const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const connection = new RTCPeerConnection();
  let keepAlive = null;
  const stop = () => {
    clearInterval(keepAlive);
    mic.getTracks().forEach((track) => track.stop());
    connection.close();
  };
  try {
    // the same order as the picture's offer: audio (now also sent), video, data channel
    connection.addTransceiver(mic.getAudioTracks()[0], { direction: 'sendrecv', streams: [mic] });
    connection.addTransceiver('video', { direction: 'recvonly' });
    if (await source.dataChannel()) connection.createDataChannel('data');
    await connection.setLocalDescription(await connection.createOffer());
    await iceGathered(connection, 3000);
    const { answerSdp, streamId } = await source.offer(connection.localDescription.sdp, true);
    await connection.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    // whether the camera takes sound: its answer then receives on the audio line (recvonly or sendrecv)
    const audio = answerSdp.split(/\r?\nm=/).find((part) => part.startsWith('audio')) ?? '';
    const takesSound = /a=(sendrecv|recvonly)/.test(audio);
    if (streamId && source.keepAlive) keepAlive = setInterval(() => source.keepAlive(streamId).catch(() => {}), KEEP_ALIVE);
    return { stop, takesSound };
  } catch (error) {
    stop();
    throw error;
  }
}

const SPEAKER_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/></svg>';
const MUTED_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/></svg>';
const MIC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';

// What a camera (a doorbell) detects, as Homey has it: shown on the picture, lit while it is true
const DETECTIONS = [
  ['alarm_doorbell', 'Ringing', 'ring', 'M12 3a5 5 0 0 0-5 5v3.5L5 15h14l-2-3.5V8a5 5 0 0 0-5-5zM10 18a2 2 0 0 0 4 0'],
  ['alarm_person', 'Person', 'person', 'M12 4a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM6 20c0-3.3 2.7-6 6-6s6 2.7 6 6'],
  ['alarm_package', 'Package', 'package', 'M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8'],
  ['alarm_vehicle', 'Vehicle', 'vehicle', 'M4 16v-4l2-5h12l2 5v4zM4 12h16M7 16v2M17 16v2'],
  ['alarm_pet', 'Animal', 'pet', 'M8 7a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM16 7a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM5 11a1.5 1.5 0 1 0 0-3M19 11a1.5 1.5 0 1 0 0-3M12 11c-3 0-5 4-5 6s2 2 5 2 5 0 5-2-2-6-5-6z'],
  ['alarm_motion', 'Motion', 'motion', 'M5 12h3M16 12h3M12 5v3M12 16v3M8 8l2 2M14 14l2 2M16 8l-2 2M8 16l2-2'],
];

function detectionsRow(device) {
  const row = el('div', 'camera-detections');
  const shown = DETECTIONS.filter(([id]) => device.capabilitiesObj?.[id] != null);
  const draw = () => {
    row.replaceChildren(...shown.map(([id, label, kind, path]) => {
      const on = device.capabilitiesObj[id].value === true;
      const chip = el('span', `camera-detection is-${kind}${on ? ' is-on' : ''}`);
      chip.title = t(label);
      chip.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
      if (on) chip.append(el('span', '', t(label)));
      return chip;
    }));
  };
  draw();
  return { row, draw, any: shown.length > 0 };
}

// The camera's own settings in Homey (a doorbell: its lights, night mode, chime volume, privacy, siren …): every
// capability it lets you set, a choice or an on/off, in a panel over the picture (so the widget keeps its height).
// The titles and choices are the device's own, as Homey gives them.
const SETTINGS_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>';

function settingsOf(device) {
  return Object.values(device.capabilitiesObj ?? {})
    .filter((c) => c.setable === true && ((c.type === 'enum' && c.values?.length) || c.type === 'boolean'))
    .filter((c) => !c.id.startsWith('button.'));
}

function settingsPanel(device, close) {
  const panel = el('div', 'camera-settings');
  const head = el('div', 'camera-settings-head');
  head.append(el('span', '', device.name));
  const shut = el('button', 'camera-settings-close');
  shut.type = 'button';
  shut.innerHTML = CLOSE_ICON;
  shut.setAttribute('aria-label', t('Close'));
  shut.addEventListener('click', close);
  head.append(shut);
  const list = el('div', 'camera-settings-list');
  panel.append(head, list);
  let arming = null; // an alarm/siren needs a second tap to turn on
  const draw = () => {
    list.replaceChildren(...settingsOf(device).map((capability) => {
      const row = el('div', 'camera-setting');
      row.append(el('span', 'camera-setting-title', capability.title ?? capability.id));
      const choices = el('div', 'camera-setting-choices');
      const set = (value) => setCapability(device, capability.id, value, draw);
      if (capability.type === 'enum') {
        for (const option of capability.values) {
          const b = el('button', `camera-choice${capability.value === option.id ? ' is-on' : ''}`, option.title ?? option.id);
          b.type = 'button';
          b.addEventListener('click', () => capability.value !== option.id && set(option.id));
          choices.append(b);
        }
      } else {
        const alarm = /alarm|siren/i.test(capability.id);
        for (const [value, label] of [[false, 'Off'], [true, 'On']]) {
          const confirming = alarm && value === true && arming === capability.id;
          const b = el('button', `camera-choice${capability.value === value ? ' is-on' : ''}${alarm && value ? ' is-alarm' : ''}${confirming ? ' is-confirm' : ''}`, confirming ? t('Tap again') : t(label));
          b.type = 'button';
          b.addEventListener('click', () => {
            if (capability.value === value) return;
            // turning a siren on: a second tap within a few seconds
            if (alarm && value === true && arming !== capability.id) {
              arming = capability.id;
              setTimeout(() => { if (arming === capability.id) { arming = null; draw(); } }, 4000);
              return draw();
            }
            arming = null;
            return set(value);
          });
          choices.append(b);
        }
      }
      row.append(choices);
      return row;
    }));
  };
  draw();
  return { panel, draw };
}

export function mountCameraLive({ body, widget }) {
  const device = findDevice(body, widget.data?.deviceId);
  if (device == null) return;
  const video = device.videos?.find((candidate) => candidate.id === widget.data?.deviceVideoId) ?? device.videos?.[0];
  const videoId = video?.videoObj?.id;
  // the dashboard's own go2rtc stream: chosen for this widget, else the one named like the camera ("deurbel" for
  // "Deurbel"), so a new widget for that camera has its sound and talking at once; "homey" keeps Homey's stream
  const chosen = widgetLayout(widget.id).stream;
  const byName = cameraStreams().find((name) => name.toLowerCase() === String(device.name).trim().toLowerCase());
  const own = chosen === 'homey' ? null : chosen || byName || null;
  if (videoId == null && !own) return note(body, `${device.name} has no live video.`);
  const source = own ? go2rtcSource(own) : homeySource(videoId);

  const frame = el('div', 'snapshot camera-live');
  const player = el('video');
  player.muted = true;
  player.playsInline = true;
  player.autoplay = true;
  // A fresh snapshot to show until the stream plays. Not when the stream is already live for another widget: its next
  // frame is a moment away, and the large snapshot would load and draw first on a slow device.
  const snapshot = device.images?.find((image) => image.type === 'camera')?.imageObj?.url;
  if (snapshot && streams.get(source.key)?.status !== '') player.poster = `${state.client.base}${snapshot}?v=${Date.now()}`;
  // Like the app: the name and the stream's title over the picture, a red "Live" once it plays, a full-screen button.
  const overlay = el('div', 'camera-overlay');
  overlay.append(el('div', 'camera-name', `${widget.title ?? device.name} - ${own || video?.title || 'Live'}`));
  const status = el('button', 'camera-status');
  status.type = 'button';
  overlay.append(status);
  const fullscreen = el('button', 'camera-fullscreen');
  fullscreen.type = 'button';
  // The same button leaves full screen again: a kiosk has no Esc key.
  const isFullscreen = () => (document.fullscreenElement ?? document.webkitFullscreenElement) === frame;
  const onFullscreenChange = () => {
    fullscreen.innerHTML = isFullscreen() ? COLLAPSE_ICON : EXPAND_ICON;
    fullscreen.setAttribute('aria-label', isFullscreen() ? 'Exit full screen' : 'Full screen');
  };
  onFullscreenChange();
  fullscreen.addEventListener('click', () => {
    if (isFullscreen()) {
      if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
      else document.webkitExitFullscreen?.();
    } else if (frame.requestFullscreen) frame.requestFullscreen().catch(() => {});
    else if (frame.webkitRequestFullscreen) frame.webkitRequestFullscreen();
    else player.webkitEnterFullscreen?.();
  });
  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);

  // Listening: the camera's sound on this screen, off until tapped (a page may only play sound after a tap)
  const controls = el('div', 'camera-controls');
  const speaker = el('button', 'camera-button camera-speaker');
  speaker.type = 'button';
  const showSpeaker = () => {
    speaker.innerHTML = player.muted ? MUTED_ICON : SPEAKER_ICON;
    speaker.classList.toggle('is-on', !player.muted);
    speaker.setAttribute('aria-label', player.muted ? t('Sound on') : t('Sound off'));
    speaker.title = speaker.getAttribute('aria-label');
  };
  let soundHint = null;
  speaker.addEventListener('click', () => {
    player.muted = !player.muted;
    if (!player.muted) player.play().catch(() => {});
    showSpeaker();
    // a moment later: say so when no sound comes from the camera
    clearTimeout(soundHint);
    if (!player.muted && shared?.soundCheck) {
      soundHint = setTimeout(async () => {
        const result = await shared.soundCheck();
        if (result === 'ok' || player.muted) return;
        showStatus(result === 'none' ? t('The camera sends no sound to Homey') : t('No sound comes in from the camera'));
        soundHint = setTimeout(() => showStatus(shared?.status ?? ''), 8000);
      }, 2500);
    }
  });
  showSpeaker();
  controls.append(speaker);

  // Talking: tap to talk, tap again to stop
  let talk = null;
  let talkTimer = null;
  let talkHint = null;
  const mic = el('button', 'camera-button camera-mic');
  mic.type = 'button';
  mic.innerHTML = MIC_ICON;
  mic.setAttribute('aria-label', t('Talk'));
  mic.title = t('Talk');
  const showMic = (mode, text) => {
    mic.classList.toggle('is-on', mode === 'on');
    mic.classList.toggle('is-busy', mode === 'busy');
    mic.setAttribute('aria-label', mode === 'on' ? t('Stop talking') : t('Talk'));
    mic.title = text || mic.getAttribute('aria-label');
    clearTimeout(talkHint);
    if (text) {
      showStatus(text);
      talkHint = setTimeout(() => showStatus(shared?.status ?? ''), 6000);
    } else showStatus(shared?.status ?? '');
  };
  const stopTalking = () => {
    clearTimeout(talkTimer);
    talk?.stop();
    talk = null;
    showMic('off');
  };
  mic.addEventListener('click', async () => {
    // no microphone in this page (not https, or a browser without one): say why instead
    if (!canTalk()) return showMic('off', window.isSecureContext ? t('This browser has no microphone') : t('Talking works only over https'));
    if (talk) return stopTalking();
    if (mic.classList.contains('is-busy')) return undefined;
    showMic('busy');
    try {
      const started = await startTalking(source);
      if (!mic.isConnected) return started.stop();
      // a camera that takes no sound back: nothing to keep open (a doorbell's button would stay blocked)
      if (!started.takesSound) {
        started.stop();
        return showMic('off', t('The camera does not take sound back'));
      }
      talk = started;
      talkTimer = setTimeout(stopTalking, TALK_LIMIT);
      // the sound on too, to hear the answer
      if (player.muted) speaker.click();
      showMic('on');
    } catch (error) {
      const denied = error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
      showMic('off', denied ? t('No access to the microphone') : `${t('Talking did not work')}: ${error.message}`);
    }
    return undefined;
  });
  if (!canTalk()) mic.classList.add('is-unavailable');
  controls.append(mic);
  const onHidden = () => document.visibilityState === 'hidden' && talk && stopTalking();
  document.addEventListener('visibilitychange', onHidden);
  // person, package, animal … recognised by the camera: on the picture, lit while Homey says so
  const detections = detectionsRow(device);
  if (detections.any) frame.append(detections.row);
  // the camera's settings (lights, night mode, chime, privacy, siren …): a button, and a panel over the picture
  let settings = null;
  if (settingsOf(device).length > 0) {
    const gear = el('button', 'camera-button camera-gear');
    gear.type = 'button';
    gear.innerHTML = SETTINGS_ICON;
    gear.setAttribute('aria-label', t('Settings'));
    gear.title = t('Settings');
    const close = () => {
      settings?.panel.remove();
      settings = null;
      gear.classList.remove('is-on');
    };
    gear.addEventListener('click', () => {
      if (settings) return close();
      settings = settingsPanel(device, close);
      frame.append(settings.panel);
      gear.classList.add('is-on');
      return undefined;
    });
    controls.prepend(gear);
  }
  const stopWatching = detections.any || settings !== undefined ? watchDevice(device, (id) => {
    if (DETECTIONS.some(([d]) => d === id)) detections.draw();
    settings?.draw();
  }) : null;
  frame.append(player, overlay, controls, fullscreen);
  body.append(frame);
  const onShape = applyCameraLayout(widget.id, frame, player, { live: true });
  player.addEventListener('loadedmetadata', () => onShape(player.videoWidth, player.videoHeight));

  const showStatus = (text) => {
    status.textContent = text || (talk ? t('Talking') : 'Live');
    status.classList.toggle('is-live', !text);
    status.classList.toggle('is-talking', !text && !!talk);
  };
  let shared = null;
  let unsubscribe = null;
  const update = ({ stream, status: text }) => {
    if (player.srcObject !== stream) {
      player.srcObject = stream;
      if (stream) player.play().catch(() => {});
    }
    showStatus(text);
  };
  player.addEventListener('loadeddata', () => shared?.playing());
  const play = () => {
    if (unsubscribe) return shared.retry();
    shared = liveStream(source);
    unsubscribe = shared.subscribe(update);
  };

  status.addEventListener('click', play);
  if (widget.data?.autoplay === false) {
    showStatus('Play live video');
  } else {
    play();
  }
  return () => {
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
    document.removeEventListener('visibilitychange', onHidden);
    clearTimeout(talkHint);
    clearTimeout(soundHint);
    clearTimeout(talkTimer);
    talk?.stop();
    unsubscribe?.();
    stopWatching?.();
    player.srcObject = null;
  };
}
