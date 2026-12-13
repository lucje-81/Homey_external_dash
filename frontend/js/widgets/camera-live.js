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

import { findDevice } from '../devices.js';
import { el, note } from '../dom.js';
import { COLLAPSE_ICON, EXPAND_ICON } from '../icons.js';
import { t } from '../i18n.js';
import { state } from '../state.js';
import { applyCameraLayout, widgetLayout } from '../widget-layout.js';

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
    const track = mic.getAudioTracks()[0];
    return { stop, takesSound, track };
  } catch (error) {
    stop();
    throw error;
  }
}

const SPEAKER_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/></svg>';
const MUTED_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/></svg>';
const MIC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';

export function mountCameraLive({ body, widget }) {
  const device = findDevice(body, widget.data?.deviceId);
  if (device == null) return;
  const video = device.videos?.find((candidate) => candidate.id === widget.data?.deviceVideoId) ?? device.videos?.[0];
  const videoId = video?.videoObj?.id;
  const own = widgetLayout(widget.id).stream;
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
  overlay.append(el('div', 'camera-name', `${widget.title ?? device.name} - ${own ?? video?.title ?? 'Live'}`));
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

  // Talking, as an intercom: hold the microphone button to talk; meanwhile the camera's sound is off here, so what the
  // doorbell's own microphone picks up from its speaker does not come back (echo). Let go to hear the answer. The
  // connection for talking opens on the first press and stays open a little while after letting go, so the next
  // press talks at once; then it closes, and a doorbell's button works again.
  const TALK_IDLE = 20_000;
  let talk = null; // { stop, takesSound, track }
  let opening = null;
  let holding = false;
  let soundBefore = false;
  let talkTimer = null;
  let talkHint = null;
  const mic = el('button', 'camera-button camera-mic');
  mic.type = 'button';
  mic.innerHTML = MIC_ICON;
  mic.setAttribute('aria-label', t('Hold to talk'));
  mic.title = t('Hold to talk');
  const showMic = (mode, text) => {
    mic.classList.toggle('is-on', mode === 'on');
    mic.classList.toggle('is-busy', mode === 'busy');
    clearTimeout(talkHint);
    if (text) {
      showStatus(text);
      talkHint = setTimeout(() => showStatus(shared?.status ?? ''), 6000);
    } else showStatus(shared?.status ?? '');
  };
  // the camera's sound on this screen, without the check the speaker button does
  const setSound = (on) => {
    player.muted = !on;
    if (on) player.play().catch(() => {});
    showSpeaker();
  };
  const stopTalking = () => {
    clearTimeout(talkTimer);
    talk?.stop();
    talk = null;
    if (holding) {
      holding = false;
      setSound(soundBefore);
    }
    showMic('off');
  };
  const closeLater = () => {
    clearTimeout(talkTimer);
    talkTimer = setTimeout(stopTalking, holding ? TALK_LIMIT : TALK_IDLE);
  };
  const press = async (event) => {
    if (event.button != null && event.button !== 0) return;
    event.preventDefault();
    if (holding) return;
    holding = true;
    soundBefore = !player.muted;
    try { mic.setPointerCapture?.(event.pointerId); } catch { /* not a pointer */ }
    if (!talk) {
      showMic('busy');
      try {
        opening = opening ?? startTalking(source);
        const started = await opening;
        opening = null;
        if (!mic.isConnected) return started.stop();
        // a camera that takes no sound back: nothing to keep open (a doorbell's button would stay blocked)
        if (!started.takesSound) {
          started.stop();
          holding = false;
          return showMic('off', t('The camera does not take sound back'));
        }
        talk = started;
      } catch (error) {
        opening = null;
        holding = false;
        const denied = error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
        return showMic('off', denied ? t('No access to the microphone') : `${t('Talking did not work')}: ${error.message}`);
      }
      // let go while it was still connecting: keep it ready, but say nothing
      if (!holding) {
        talk.track.enabled = false;
        closeLater();
        return showMic('off');
      }
    }
    talk.track.enabled = true;
    setSound(false);
    closeLater();
    showMic('on');
    return undefined;
  };
  const release = () => {
    if (!holding) return;
    holding = false;
    if (talk) {
      talk.track.enabled = false;
      // let go: the visitor's answer can be heard
      setSound(true);
      closeLater();
    }
    showMic('off');
  };
  mic.addEventListener('pointerdown', press);
  mic.addEventListener('pointerup', release);
  mic.addEventListener('pointercancel', release);
  mic.addEventListener('lostpointercapture', release);
  mic.addEventListener('contextmenu', (event) => event.preventDefault());
  mic.addEventListener('keydown', (event) => {
    if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) press(event);
  });
  mic.addEventListener('keyup', (event) => {
    if (event.key === ' ' || event.key === 'Enter') release();
  });
  if (canTalk()) controls.append(mic);
  const onHidden = () => document.visibilityState === 'hidden' && talk && stopTalking();
  document.addEventListener('visibilitychange', onHidden);
  frame.append(player, overlay, controls, fullscreen);
  body.append(frame);
  const onShape = applyCameraLayout(widget.id, frame, player, { live: true });
  player.addEventListener('loadedmetadata', () => onShape(player.videoWidth, player.videoHeight));

  const showStatus = (text) => {
    const talking = holding && talk != null;
    status.textContent = text || (talking ? t('Talking') : 'Live');
    status.classList.toggle('is-live', !text);
    status.classList.toggle('is-talking', !text && talking);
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
    player.srcObject = null;
  };
}
