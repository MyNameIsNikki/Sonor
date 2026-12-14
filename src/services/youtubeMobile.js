// YouTube: скачивание аудио и обложек на телефон для офлайн-прослушивания.
import * as FileSystem from 'expo-file-system';
import youtube from './youtube';

const MAX_BYTES = 300 * 1024 * 1024;
const ROOT = FileSystem.documentDirectory ? `${FileSystem.documentDirectory}youtube/` : null;
const COVERS = FileSystem.documentDirectory ? `${FileSystem.documentDirectory}youtube-covers/` : null;

function safeName(value) {
  return String(value || 'track')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90) || 'track';
}

async function ensureDir(dir) {
  if (!dir) throw new Error('Хранилище устройства недоступно');
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
}

async function fileSize(uri) {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    return info && info.exists && info.size ? info.size : 0;
  } catch (error) {
    return 0;
  }
}

async function contentLength(url, headers) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 20000) : null;
  try {
    const response = await fetch(url, {
      headers: Object.assign({ range: 'bytes=0-0' }, headers),
      signal: controller ? controller.signal : undefined
    });
    if (response.status !== 206) throw new Error(`Сервер вернул ${response.status}`);
    const range = response.headers.get('content-range') || '';
    const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(range);
    const total = match ? Number(match[1]) : 0;
    if (!total) throw new Error('Не удалось определить размер файла');
    return total;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function downloadAudio(resolved, destination, onProgress) {
  await ensureDir(destination.slice(0, destination.lastIndexOf('/') + 1));
  const headers = Object.assign({}, resolved.httpHeaders || {});
  // И googlevideo, и Invidious отдают аудио только по явному Range.
  // Если сервер не поддерживает Range, скачиваем как обычно.
  try {
    const total = await contentLength(resolved.audioUrl, headers);
    if (total > MAX_BYTES) throw new Error('Файл больше 300 МБ');
    headers.range = `bytes=0-${total - 1}`;
  } catch (error) {
    delete headers.range;
  }
  const resumable = FileSystem.createDownloadResumable(resolved.audioUrl, destination, { headers }, (event) => {
    const total = Number(event.totalBytesExpectedToWrite) || 0;
    const written = Number(event.totalBytesWritten) || 0;
    if (total > 0 && typeof onProgress === 'function') {
      onProgress(Math.min(1, written / total));
    }
  });
  const result = await resumable.downloadAsync();
  const uri = result && result.uri ? result.uri : destination;
  const size = await fileSize(uri);
  if (!size) {
    await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
    throw new Error('YouTube вернул пустой файл');
  }
  if (size > MAX_BYTES) {
    await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
    throw new Error('Файл больше 300 МБ');
  }
  return { uri: uri, size: size };
}

async function downloadCover(imageUrl, videoId) {
  if (!imageUrl || !COVERS) return null;
  await ensureDir(COVERS);
  const target = `${COVERS}yt_${videoId}.jpg`;
  if (await fileSize(target)) return target;
  try {
    const result = await FileSystem.downloadAsync(imageUrl, target);
    return (await fileSize(result.uri)) ? result.uri : null;
  } catch (error) {
    await FileSystem.deleteAsync(target, { idempotent: true }).catch(() => {});
    return null;
  }
}

/**
 * Скачивает плейлист или одно видео YouTube.
 * Возвращает { tracks, collections, stats, warnings } в формате импорта ссылки.
 */
export async function importYouTubePlaylist(link, options = {}) {
  if (!ROOT) throw new Error('Хранилище устройства недоступно');
  const notify = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  const inspected = await youtube.inspectLink(link, {
    limit: options.limit,
    onProgress: notify
  });
  const videos = inspected.videos || [];
  if (!videos.length) throw new Error('Не найдено ни одного трека');

  const collection = inspected.collection;
  const isPlaylist = String(collection.id).indexOf('youtube_video_') !== 0;
  const folder = isPlaylist ? `${ROOT}${safeName(collection.title)}/` : ROOT;
  await ensureDir(folder);

  const tracks = [];
  const warnings = [];
  const total = videos.length;
  const pad = total >= 100 ? 3 : 2;

  for (let index = 0; index < total; index++) {
    const video = videos[index];
    const label = `Скачиваем ${index + 1} из ${total}: ${video.title}`;
    notify({ phase: 'download', message: label, loaded: `${index + 1}/${total}` });

    try {
      // Сначала пробуем прямую ссылку: она быстрее. Если скачивание
      // сорвётся, ниже переключимся на Invidious.
      let info = await youtube.resolveAudio(video.videoId, {
        metadata: video
      });
      const number = String(index + 1).padStart(pad, '0');
      const base = `${number} - ${safeName(info.artist || video.artist || 'YouTube')} - ${safeName(info.title || video.title)}`;
      let destination = `${folder}${base}.${info.extension || 'm4a'}`;
      let uri = destination;
      let size = await fileSize(destination);

      if (!size) {
        const report = (ratio) => {
          if (ratio > 0) {
            notify({
              phase: 'download',
              message: `${label} (${Math.round(ratio * 100)}%)`,
              loaded: `${index + 1}/${total}`
            });
          }
        };
        try {
          const downloaded = await downloadAudio(info, destination, report);
          uri = downloaded.uri;
          size = downloaded.size;
        } catch (firstError) {
          if (info.chunked) throw firstError;
          // Прямая ссылка не сработала — пробуем через Invidious.
          const fallback = await youtube.resolveAudio(video.videoId, {
            forceInvidious: true,
            metadata: video
          });
          const fallbackDestination = `${folder}${base}.${fallback.extension || 'm4a'}`;
          const downloaded = await downloadAudio(fallback, fallbackDestination, report);
          info = fallback;
          destination = fallbackDestination;
          uri = downloaded.uri;
          size = downloaded.size;
        }
      }

      const cover = await downloadCover(info.image || video.image, video.videoId);
      tracks.push({
        id: video.id,
        externalId: video.videoId,
        title: info.title || video.title,
        artist: info.artist || video.artist || 'YouTube',
        album: isPlaylist ? collection.title : '',
        duration: Math.max(1, Math.round(info.duration || video.duration || 0)),
        url: uri,
        path: uri,
        image: cover || info.image || video.image || null,
        source: 'youtube',
        provider: 'youtube',
        origin: collection.id
      });
    } catch (error) {
      warnings.push(`${video.title}: ${error && error.message ? error.message : 'не удалось скачать'}`);
    }
  }

  if (!tracks.length) {
    throw new Error(warnings[0] || 'Не удалось скачать ни одного трека');
  }

  const savedCollection = {
    id: collection.id,
    source: 'youtube',
    type: 'playlist',
    title: collection.title,
    subtitle: `YouTube · ${tracks.length} ${youtube.pluralTracks(tracks.length)}`,
    image: collection.image || tracks[0].image,
    trackIds: tracks.map((track) => track.id)
  };

  return {
    tracks: tracks,
    collections: [savedCollection],
    stats: { tracks: tracks.length },
    warnings: warnings.slice(0, 20)
  };
}

export default importYouTubePlaylist;
