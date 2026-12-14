'use strict';

/**
 * YouTube: разбор ссылок, получение плейлиста и прямой аудиоссылки.
 * Модуль не зависит от Electron и React Native — только fetch, поэтому
 * используется и в main-процессе ПК, и в мобильном приложении.
 *
 * Аудио берём через клиент ANDROID_VR: он отдаёт готовые ссылки на m4a
 * без расшифровки подписи, а формат mp4a играется и Chromium, и Android.
 */

const INNERTUBE = 'https://www.youtube.com/youtubei/v1/';
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const VR_UA = 'com.google.android.apps.youtube.vr.oculus/1.65.10 ' +
  '(Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';
const VISITOR_TTL = 30 * 60 * 1000;

const WEB_CLIENT = {
  clientName: 'WEB',
  clientVersion: '2.20241202.07.00',
  hl: 'ru',
  gl: 'RU'
};

const VR_CLIENT = {
  clientName: 'ANDROID_VR',
  clientVersion: '1.65.10',
  androidSdkVersion: 32,
  deviceMake: 'Oculus',
  deviceModel: 'Quest 3',
  osName: 'Android',
  osVersion: '12L',
  hl: 'ru',
  gl: 'RU'
};

const INVIDIOUS_HEADERS = {
  'user-agent': WEB_UA,
  'accept': '*/*',
  'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8'
};

// Публичный прокси Invidious умеет отдавать готовый m4a через
// /latest_version. Это запасной путь, когда Innertube требует вход.
const INVIDIOUS_INSTANCES = [
  'https://yt.chocolatemoo53.com',
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://invidious.tiekoetter.com'
];

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 300;

// На ПК подставляем net.fetch из Electron: он ходит через сетевой стек
// Chromium и потому проходит проверки YouTube лучше, чем Node fetch.
let fetchImpl = typeof fetch === 'function' ? fetch.bind(typeof globalThis !== 'undefined' ? globalThis : null) : null;

function setFetch(fn) {
  fetchImpl = typeof fn === 'function' ? fn : null;
}

function httpFetch() {
  if (!fetchImpl) throw new Error('Сеть недоступна');
  return fetchImpl;
}

function delay(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function text(value, fallback) {
  if (value === undefined || value === null) return fallback === undefined ? '' : fallback;
  const result = String(value).trim();
  return result || (fallback === undefined ? '' : fallback);
}

function isVideoId(value) {
  return /^[A-Za-z0-9_-]{11}$/.test(text(value));
}

function decode(value) {
  try {
    return decodeURIComponent(String(value || '').replace(/\+/g, ' '));
  } catch (err) {
    return String(value || '');
  }
}

function paramValue(query, name) {
  const parts = String(query || '').replace(/^\?/, '').split('&');
  for (let i = 0; i < parts.length; i++) {
    const pair = parts[i].split('=');
    if (decode(pair[0]) === name) return decode(pair.slice(1).join('='));
  }
  return '';
}

/**
 * Понимает youtu.be/ID, watch?v=ID, /shorts/ID, /live/ID, /embed/ID,
 * playlist?list=ID, music.youtube.com и голый ID.
 */
function parseYouTubeUrl(value) {
  const raw = text(value);
  if (!raw) return null;

  if (isVideoId(raw)) return { type: 'video', videoId: raw };
  if (/^(PL|UU|LL|FL|OLAK5uy_|RD|MP)[A-Za-z0-9_-]{10,}$/.test(raw)) {
    return { type: 'playlist', listId: raw };
  }

  const withoutScheme = raw.replace(/^https?:\/\//i, '').replace(/^www\./i, '')
    .replace(/^m\./i, '').replace(/^music\./i, '');
  const slash = withoutScheme.indexOf('/');
  const host = (slash === -1 ? withoutScheme : withoutScheme.slice(0, slash)).toLowerCase();
  if (host !== 'youtube.com' && host !== 'youtu.be' && host !== 'youtube-nocookie.com') {
    return null;
  }

  const rest = slash === -1 ? '/' : withoutScheme.slice(slash);
  const hashIndex = rest.indexOf('#');
  const withoutHash = hashIndex === -1 ? rest : rest.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf('?');
  const path = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : withoutHash.slice(queryIndex + 1);

  const listId = paramValue(query, 'list');
  const v = paramValue(query, 'v');
  if (listId) {
    return { type: 'playlist', listId: listId, videoId: isVideoId(v) ? v : null };
  }

  if (host === 'youtu.be') {
    const id = path.split('/').filter(Boolean)[0];
    return isVideoId(id) ? { type: 'video', videoId: id } : null;
  }

  if (isVideoId(v)) return { type: 'video', videoId: v };
  const short = path.match(/\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/);
  return short ? { type: 'video', videoId: short[1] } : null;
}

function parseDurationText(value) {
  const raw = text(value);
  if (!raw) return 0;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.round(Number(raw));
  const parts = raw.split(':').map(Number);
  if (parts.some(function (part) { return !Number.isFinite(part); })) return 0;
  let seconds = 0;
  for (let i = 0; i < parts.length; i++) seconds = seconds * 60 + parts[i];
  return Math.max(0, Math.round(seconds));
}

function cleanTitle(value, artist) {
  let original = text(value);
  if (!original) return '';
  const performer = text(artist);
  if (performer) {
    const prefix = performer.toLowerCase() + ' - ';
    if (original.toLowerCase().indexOf(prefix) === 0) {
      original = original.slice(prefix.length);
    }
  }
  const cleaned = original.replace(/\s*[\(\[]([^\)\]]*)[\)\]]/g, function (full, inner) {
    const plain = text(inner).toLowerCase();
    if (/^(official\s*)?(music\s*)?(video|audio)$/.test(plain) ||
        /^official\s*(lyric|lyrics)\s*video$/.test(plain) ||
        /^(lyric|lyrics)\s*video$/.test(plain) ||
        /^(lyrics?|visualizer|m\/v|video\s*oficial|video\s*lyric|performance\s*video|hd|hq|4k|8k)$/.test(plain)) {
      return '';
    }
    return full;
  }).replace(/\s{2,}/g, ' ').trim();
  return cleaned || original;
}

async function requestJson(endpoint, body, userAgent, extraHeaders) {
  const url = INNERTUBE + endpoint + '?prettyPrint=false';
  const headers = Object.assign({
    'content-type': 'application/json',
    'accept-language': 'ru,en;q=0.9',
    'user-agent': userAgent || WEB_UA
  }, extraHeaders || {});
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    let timer = null;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    try {
      if (controller) timer = setTimeout(function () { controller.abort(); }, 25000);
      const response = await httpFetch()(url, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(body),
        signal: controller ? controller.signal : undefined
      });
      if (!response.ok) throw new Error('YouTube ответил ' + response.status);
      return await response.json();
    } catch (err) {
      lastError = err;
      if (attempt < 2) await delay(400 * (attempt + 1));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastError || new Error('Не удалось связаться с YouTube');
}

function browse(body) {
  return requestJson('browse', Object.assign({ context: { client: WEB_CLIENT } }, body), WEB_UA);
}

function walk(node, visit, depth) {
  if (!node || typeof node !== 'object' || (depth || 0) > 40) return;
  visit(node);
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i++) walk(node[keys[i]], visit, (depth || 0) + 1);
}

function largestThumbnail(sources) {
  const list = (Array.isArray(sources) ? sources : []).filter(function (item) {
    return item && item.url && /^https?:/i.test(String(item.url));
  });
  if (!list.length) return null;
  const best = list.reduce(function (current, item) {
    const width = Number(item.width) || 0;
    const currentWidth = Number(current.width) || 0;
    return width > currentWidth ? item : current;
  }, list[0]);
  return String(best.url);
}

function parseLockup(lockup) {
  if (!lockup || !lockup.contentId) return null;
  const id = text(lockup.contentId);
  if (!isVideoId(id)) return null;

  const meta = lockup.metadata && lockup.metadata.lockupMetadataViewModel;
  const rows = meta && meta.metadata && meta.metadata.contentMetadataViewModel &&
    meta.metadata.contentMetadataViewModel.metadataRows;
  let artist = '';
  if (Array.isArray(rows)) {
    for (let i = 0; i < rows.length && !artist; i++) {
      const parts = rows[i] && rows[i].metadataParts;
      if (Array.isArray(parts) && parts[0] && parts[0].text) {
        artist = text(parts[0].text.content);
      }
    }
  }
  const title = meta && meta.title ? text(meta.title.content) : '';

  let duration = 0;
  const overlays = lockup.contentImage && lockup.contentImage.thumbnailViewModel &&
    lockup.contentImage.thumbnailViewModel.overlays;
  walk(overlays, function (node) {
    if (!duration && node.thumbnailBadgeViewModel && node.thumbnailBadgeViewModel.text) {
      duration = parseDurationText(node.thumbnailBadgeViewModel.text);
    }
  });

  const image = largestThumbnail(
    lockup.contentImage && lockup.contentImage.thumbnailViewModel &&
    lockup.contentImage.thumbnailViewModel.image &&
    lockup.contentImage.thumbnailViewModel.image.sources
  ) || 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg';

  return {
    videoId: id,
    id: 'youtube_' + id,
    title: cleanTitle(title, artist) || title || id,
    artist: artist,
    duration: duration,
    image: image
  };
}

function parseLegacyVideo(renderer) {
  if (!renderer || !isVideoId(renderer.videoId)) return null;
  const id = renderer.videoId;
  let title = '';
  if (renderer.title) {
    title = renderer.title.runs
      ? renderer.title.runs.map(function (part) { return part.text || ''; }).join('')
      : text(renderer.title.simpleText);
  }
  const artist = text(renderer.shortBylineText && renderer.shortBylineText.runs &&
    renderer.shortBylineText.runs[0] && renderer.shortBylineText.runs[0].text);
  return {
    videoId: id,
    id: 'youtube_' + id,
    title: cleanTitle(title, artist) || title || id,
    artist: artist,
    duration: parseDurationText(renderer.lengthText && renderer.lengthText.simpleText),
    image: 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg'
  };
}

function extractVideos(json, videos, seen) {
  walk(json, function (node) {
    if (node.lockupViewModel) {
      const video = parseLockup(node.lockupViewModel);
      if (video && !seen[video.videoId]) {
        seen[video.videoId] = true;
        videos.push(video);
      }
    } else if (node.playlistVideoRenderer) {
      const video = parseLegacyVideo(node.playlistVideoRenderer);
      if (video && !seen[video.videoId]) {
        seen[video.videoId] = true;
        videos.push(video);
      }
    }
  });
}

function extractContinuations(json) {
  const tokens = [];
  const seen = Object.create(null);
  walk(json, function (node) {
    const command = node.continuationCommand;
    if (command && command.token) {
      const token = String(command.token);
      if (!seen[token]) {
        seen[token] = true;
        tokens.push(token);
      }
    }
  });
  return tokens;
}

function playlistTitle(json) {
  return text(json && json.metadata && json.metadata.playlistMetadataRenderer &&
    json.metadata.playlistMetadataRenderer.title) ||
    text(json && json.header && json.header.pageHeaderRenderer &&
      json.header.pageHeaderRenderer.pageTitle) ||
    text(json && json.header && json.header.playlistHeaderRenderer &&
      json.header.playlistHeaderRenderer.title && json.header.playlistHeaderRenderer.title.simpleText) ||
    '';
}

function normalizeLimit(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.round(number)));
}

async function inspectPlaylist(listId, options) {
  const settings = options || {};
  const limit = normalizeLimit(settings.limit);
  const notify = typeof settings.onProgress === 'function' ? settings.onProgress : function () {};

  notify({ phase: 'list', message: 'Получаем список треков плейлиста…' });
  const first = await browse({ browseId: 'VL' + listId });
  const videos = [];
  const seen = Object.create(null);
  extractVideos(first, videos, seen);

  const usedTokens = Object.create(null);
  let tokens = extractContinuations(first);
  let pages = 0;
  while (videos.length < limit && tokens.length && pages < 20) {
    const token = tokens.shift();
    if (!token || usedTokens[token]) continue;
    usedTokens[token] = true;
    pages++;
    let page;
    try {
      page = await browse({ continuation: token });
    } catch (err) {
      break;
    }
    extractVideos(page, videos, seen);
    const more = extractContinuations(page);
    for (let i = 0; i < more.length; i++) {
      if (!usedTokens[more[i]]) tokens.push(more[i]);
    }
    notify({
      phase: 'list',
      message: 'Найдено треков: ' + videos.length + '…'
    });
  }

  const title = playlistTitle(first) || 'YouTube';
  const list = videos.slice(0, limit);
  if (!list.length) throw new Error('В плейлисте не найдено доступных треков');

  return {
    collection: {
      id: 'youtube_' + listId,
      source: 'youtube',
      type: 'playlist',
      title: title,
      subtitle: 'YouTube · ' + list.length + ' ' + pluralTracks(list.length),
      image: list[0].image,
      trackIds: list.map(function (video) { return video.id; })
    },
    videos: list
  };
}

async function inspectVideo(videoId) {
  const info = await resolveAudio(videoId);
  const video = {
    videoId: videoId,
    id: 'youtube_' + videoId,
    title: info.title || videoId,
    artist: info.artist || '',
    duration: info.duration || 0,
    image: info.image || ('https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg')
  };
  return {
    collection: {
      id: 'youtube_video_' + videoId,
      source: 'youtube',
      type: 'playlist',
      title: video.title,
      subtitle: 'YouTube · 1 трек',
      image: video.image,
      trackIds: [video.id]
    },
    videos: [video],
    audio: info
  };
}

/**
 * Возвращает описание ссылки: коллекцию и список видео.
 * Для одиночного видео сразу прикладывает готовую аудиоссылку.
 */
async function inspectLink(link, options) {
  const parsed = parseYouTubeUrl(link);
  if (!parsed) throw new Error('Это не похоже на ссылку YouTube');
  if (parsed.type === 'video') {
    const result = await inspectVideo(parsed.videoId);
    return result;
  }
  return inspectPlaylist(parsed.listId, options);
}

function pickAudioFormat(formats) {
  const list = (Array.isArray(formats) ? formats : []).filter(function (format) {
    return format && format.url && /^audio\//i.test(String(format.mimeType || ''));
  });
  if (!list.length) return null;

  function rank(format) {
    const mime = String(format.mimeType || '').toLowerCase();
    if (mime.indexOf('audio/mp4') === 0) return 3;
    if (mime.indexOf('audio/webm') === 0) return 2;
    if (mime.indexOf('audio/mpeg') === 0) return 1;
    return 0;
  }

  return list.reduce(function (best, format) {
    if (!best) return format;
    const diff = rank(format) - rank(best);
    if (diff !== 0) return diff > 0 ? format : best;
    return (Number(format.bitrate) || 0) > (Number(best.bitrate) || 0) ? format : best;
  }, null);
}

function extensionForFormat(format) {
  const mime = String(format && format.mimeType || '').toLowerCase();
  if (mime.indexOf('audio/mp4') === 0) return 'm4a';
  if (mime.indexOf('audio/webm') === 0) return 'webm';
  if (mime.indexOf('audio/mpeg') === 0) return 'mp3';
  return 'm4a';
}

let visitorCache = null;
// Детали страницы просмотра кэшируются отдельно для каждого видео: visitor
// общий для всего сеанса, а название и длительность у треков разные.
const watchDetailsCache = Object.create(null);
// Инстанс Invidious, который только что ответил ошибкой, не стоит дёргать
// для каждого следующего трека — иначе импорт плейлиста встаёт на минуты.
const invidiousHealth = Object.create(null);
const INVIDIOUS_COOLDOWN = 10 * 60 * 1000;

function fetchWithTimeout(url, options, timeoutMs) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer = null;
  if (controller) timer = setTimeout(function () { controller.abort(); }, timeoutMs);
  const settings = Object.assign({}, options || {});
  if (controller) settings.signal = controller.signal;
  return httpFetch()(url, settings).finally(function () {
    if (timer) clearTimeout(timer);
  });
}

function unescapeJsonString(value) {
  try {
    return JSON.parse('"' + String(value || '') + '"');
  } catch (err) {
    return String(value || '').replace(/\\\//g, '/').replace(/\\u0026/g, '&');
  }
}

/**
 * Разбирает videoDetails со страницы просмотра: она отдаёт название,
 * автора, длительность и обложку даже когда плеер требует вход.
 */
function parseWatchDetails(html, videoId) {
  const index = html.indexOf('"videoDetails":');
  const slice = index >= 0 ? html.slice(index, index + 6000) : '';
  const read = function (pattern) {
    const match = slice.match(pattern);
    return match ? unescapeJsonString(match[1]) : '';
  };
  const title = read(/"title":"((?:[^"\\]|\\.)*)"/);
  const artist = read(/"author":"((?:[^"\\]|\\.)*)"/);
  const length = (slice.match(/"lengthSeconds":"(\d+)"/) || [])[1];
  let image = '';
  const thumbs = slice.match(/"thumbnail":\{"thumbnails":\[([^\]]*)\]/);
  if (thumbs) {
    const urls = [];
    const re = /"url":"((?:[^"\\]|\\.)*)"/g;
    let match;
    while ((match = re.exec(thumbs[1]))) urls.push(unescapeJsonString(match[1]));
    image = urls.length ? urls[urls.length - 1] : '';
  }
  return {
    title: title,
    artist: artist,
    duration: Math.max(0, Math.round(Number(length) || 0)),
    image: image || ('https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg')
  };
}

/**
 * YouTube выдаёт VISITOR_DATA на обычной странице просмотра. Без него
 * Innertube для части видео отвечает LOGIN_REQUIRED («подтвердите, что вы
 * не бот»), даже если клиент ANDROID_VR выбран правильно.
 */
async function fetchWatchPage(videoId) {
  const now = Date.now();
  const cachedDetails = watchDetailsCache[videoId];
  if (visitorCache && visitorCache.expires > now &&
      cachedDetails && cachedDetails.expires > now) {
    return { visitor: visitorCache.value, details: cachedDetails.value };
  }

  const url = 'https://www.youtube.com/watch?v=' + encodeURIComponent(videoId) +
    '&bpctr=9999999999&has_verified=1';
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          'user-agent': WEB_UA,
          'accept-language': 'ru,en;q=0.9',
          'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      }, 15000);
      if (!response.ok) throw new Error('YouTube ответил ' + response.status);
      const html = await response.text();
      const visitorMatch = html.match(/"VISITOR_DATA":"([^"]+)"/);
      const value = {
        visitor: visitorMatch && visitorMatch[1] ? visitorMatch[1] : '',
        details: parseWatchDetails(html, videoId)
      };
      if (value.visitor) {
        visitorCache = { value: value.visitor, expires: Date.now() + VISITOR_TTL };
      }
      watchDetailsCache[videoId] = {
        value: value.details,
        expires: Date.now() + VISITOR_TTL
      };
      return value;
    } catch (err) {
      lastError = err;
      if (attempt === 0) await delay(400);
    }
  }
  throw lastError || new Error('Не удалось подготовить запрос к YouTube');
}

function parseContentRange(value) {
  const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(String(value || ''));
  return match ? Number(match[1]) : 0;
}

function pickMeta(watchDetails, fallbackMeta, videoId) {
  const watch = watchDetails || {};
  const fallback = fallbackMeta || {};
  const title = watch.title || fallback.title || videoId;
  const artist = watch.artist || fallback.artist || '';
  return {
    title: cleanTitle(title, artist) || title,
    artist: artist,
    duration: Math.max(0, Math.round(Number(watch.duration) || Number(fallback.duration) || 0)),
    image: watch.image || fallback.image || ('https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg')
  };
}

async function resolveViaInvidious(videoId, watchDetails, fallbackMeta) {
  const instances = INVIDIOUS_INSTANCES.slice();
  if (typeof process !== 'undefined' && process.env && process.env.SONOR_INVIDIOUS) {
    process.env.SONOR_INVIDIOUS.split(',').forEach(function (value) {
      const host = text(value);
      if (host) instances.unshift(host);
    });
  }

  const meta = pickMeta(watchDetails, fallbackMeta, videoId);
  let lastError = null;
  for (let i = 0; i < instances.length; i++) {
    const base = instances[i].replace(/\/+$/, '');
    if (invidiousHealth[base] && invidiousHealth[base] > Date.now()) continue;
    const variants = [
      { itag: 140, bitrate: 128000 },
      { itag: 139, bitrate: 48000 }
    ];
    let instanceFailed = false;
    for (let j = 0; j < variants.length; j++) {
      const variant = variants[j];
      const url = base + '/latest_version?id=' + encodeURIComponent(videoId) +
        '&itag=' + variant.itag;
      try {
        const probe = await fetchWithTimeout(url, {
          headers: Object.assign({ range: 'bytes=0-0' }, INVIDIOUS_HEADERS)
        }, 6000);
        if (probe.status !== 206) throw new Error('сервер вернул ' + probe.status);
        const total = parseContentRange(probe.headers.get('content-range'));
        if (probe.body && probe.body.cancel) {
          try { await probe.body.cancel(); } catch (err) { /* тело уже прочитано */ }
        }
        if (!total) throw new Error('не удалось определить размер файла');
        delete invidiousHealth[base];
        return {
          videoId: videoId,
          audioUrl: url,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          bitrate: variant.bitrate,
          contentLength: total,
          title: meta.title,
          artist: meta.artist,
          duration: meta.duration,
          image: meta.image,
          chunked: true,
          httpHeaders: Object.assign({}, INVIDIOUS_HEADERS)
        };
      } catch (err) {
        lastError = err;
        instanceFailed = true;
      }
    }
    if (instanceFailed) invidiousHealth[base] = Date.now() + INVIDIOUS_COOLDOWN;
  }
  throw lastError || new Error('Не удалось получить аудиодорожку');
}

async function resolveAudio(videoId, options) {
  if (!isVideoId(videoId)) throw new Error('Неверный идентификатор видео');
  const settings = options || {};
  let watch = null;
  try {
    watch = await fetchWatchPage(videoId);
  } catch (err) {
    watch = null;
  }

  let directError = null;
  if (!settings.forceInvidious) {
    const headers = { origin: 'https://www.youtube.com' };
    const visitor = watch && watch.visitor ? watch.visitor : '';
    if (visitor) {
      headers['x-goog-visitor-id'] = visitor;
      headers['x-youtube-client-name'] = '28';
      headers['x-youtube-client-version'] = '1.65.10';
    }

    try {
      const json = await requestJson('player', {
        videoId: videoId,
        context: { client: VR_CLIENT },
        playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
        contentCheckOk: true,
        racyCheckOk: true
      }, VR_UA, headers);

      const status = json.playabilityStatus && json.playabilityStatus.status;
      if (!status || status === 'OK') {
        const format = pickAudioFormat(json.streamingData && json.streamingData.adaptiveFormats);
        if (format) {
          const details = json.videoDetails || {};
          const watchDetails = Object.assign({}, watch && watch.details);
          if (details.title) watchDetails.title = details.title;
          if (details.author) watchDetails.artist = details.author;
          if (details.ownerChannelName && !watchDetails.artist) watchDetails.artist = details.ownerChannelName;
          if (details.lengthSeconds) watchDetails.duration = Number(details.lengthSeconds);
          const meta = pickMeta(watchDetails, settings.metadata, videoId);
          return {
            videoId: videoId,
            audioUrl: String(format.url),
            mimeType: String(format.mimeType || ''),
            extension: extensionForFormat(format),
            bitrate: Number(format.bitrate) || 0,
            contentLength: Number(format.contentLength) || 0,
            title: meta.title,
            artist: meta.artist,
            duration: meta.duration,
            image: largestThumbnail(details.thumbnail && details.thumbnail.thumbnails) || meta.image,
            chunked: false,
            httpHeaders: { 'user-agent': VR_UA, 'origin': 'https://www.youtube.com' }
          };
        }
        directError = new Error('Не удалось найти аудиодорожку');
      } else {
        const reason = text(json.playabilityStatus.reason || json.playabilityStatus.status);
        directError = new Error(
          status === 'UNPLAYABLE' || status === 'ERROR'
            ? 'Видео недоступно для скачивания' + (reason ? ': ' + reason : '')
            : 'YouTube не отдал аудио' + (reason ? ': ' + reason : '')
        );
      }
    } catch (err) {
      directError = err;
    }
  }

  try {
    return await resolveViaInvidious(videoId, watch && watch.details, settings.metadata);
  } catch (err) {
    // Не показываем пользователю технические коды YouTube: чаще всего это
    // временное ограничение со стороны сервиса, а не поломка приложения.
    throw new Error(
      'YouTube временно ограничил скачивание. Попробуйте позже или другое видео.'
    );
  }
}

function pluralTracks(count) {
  const value = Math.abs(Number(count) || 0) % 100;
  const last = value % 10;
  if (value > 10 && value < 20) return 'треков';
  if (last === 1) return 'трек';
  if (last >= 2 && last <= 4) return 'трека';
  return 'треков';
}

module.exports = {
  DEFAULT_LIMIT: DEFAULT_LIMIT,
  MAX_LIMIT: MAX_LIMIT,
  cleanTitle: cleanTitle,
  extensionForFormat: extensionForFormat,
  inspectLink: inspectLink,
  inspectPlaylist: inspectPlaylist,
  inspectVideo: inspectVideo,
  normalizeLimit: normalizeLimit,
  parseDurationText: parseDurationText,
  parseYouTubeUrl: parseYouTubeUrl,
  pickAudioFormat: pickAudioFormat,
  pluralTracks: pluralTracks,
  resolveAudio: resolveAudio,
  setFetch: setFetch
};
