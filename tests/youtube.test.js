'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const youtube = require('../src/services/youtube');

test('parseYouTubeUrl: варианты ссылок на видео', function () {
  const cases = [
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['https://youtu.be/dQw4w9WgXcQ?t=42', 'dQw4w9WgXcQ'],
    ['https://music.youtube.com/watch?v=dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['https://www.youtube.com/shorts/dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['https://www.youtube.com/live/dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['dQw4w9WgXcQ', 'dQw4w9WgXcQ']
  ];
  for (const [url, id] of cases) {
    const parsed = youtube.parseYouTubeUrl(url);
    assert.equal(parsed.type, 'video', url);
    assert.equal(parsed.videoId, id, url);
  }
});

test('parseYouTubeUrl: плейлисты и мусор', function () {
  const playlist = youtube.parseYouTubeUrl('https://www.youtube.com/playlist?list=PLabcdefghijklmnop');
  assert.equal(playlist.type, 'playlist');
  assert.equal(playlist.listId, 'PLabcdefghijklmnop');

  const withVideo = youtube.parseYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabcdefghijklmnop');
  assert.equal(withVideo.type, 'playlist');
  assert.equal(withVideo.videoId, 'dQw4w9WgXcQ');

  assert.equal(youtube.parseYouTubeUrl('https://example.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(youtube.parseYouTubeUrl('not a link'), null);
  assert.equal(youtube.parseYouTubeUrl(''), null);
});

test('parseDurationText: секунды и часы', function () {
  assert.equal(youtube.parseDurationText('3:55'), 235);
  assert.equal(youtube.parseDurationText('1:02:03'), 3723);
  assert.equal(youtube.parseDurationText('215'), 215);
  assert.equal(youtube.parseDurationText(''), 0);
  assert.equal(youtube.parseDurationText('abc'), 0);
});

test('cleanTitle: убирает только служебные пометки', function () {
  assert.equal(youtube.cleanTitle('Song Name (Official Video)'), 'Song Name');
  assert.equal(youtube.cleanTitle('Song Name [Official Music Video]'), 'Song Name');
  assert.equal(youtube.cleanTitle('Song Name (Lyrics)'), 'Song Name');
  assert.equal(youtube.cleanTitle('Song Name (Live)'), 'Song Name (Live)');
  assert.equal(youtube.cleanTitle('Song Name (feat. Someone)'), 'Song Name (feat. Someone)');
  assert.equal(youtube.cleanTitle(''), '');
});

test('pickAudioFormat: mp4 в приоритете, затем битрейт', function () {
  const webm = { mimeType: 'audio/webm; codecs="opus"', bitrate: 160000, url: 'a' };
  const lowMp4 = { mimeType: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 50000, url: 'b' };
  const highMp4 = { mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000, url: 'c' };
  assert.equal(youtube.pickAudioFormat([webm, lowMp4, highMp4]).url, 'c');
  assert.equal(youtube.pickAudioFormat([webm, lowMp4]).url, 'b');
  assert.equal(youtube.pickAudioFormat([]), null);
  assert.equal(youtube.pickAudioFormat([{ mimeType: 'video/mp4', url: 'v' }]), null);
});

test('extensionForFormat', function () {
  assert.equal(youtube.extensionForFormat({ mimeType: 'audio/mp4; codecs="mp4a.40.2"' }), 'm4a');
  assert.equal(youtube.extensionForFormat({ mimeType: 'audio/webm; codecs="opus"' }), 'webm');
  assert.equal(youtube.extensionForFormat({ mimeType: 'audio/mpeg' }), 'mp3');
});

test('normalizeLimit и pluralTracks', function () {
  assert.equal(youtube.normalizeLimit(undefined), 50);
  assert.equal(youtube.normalizeLimit(0), 50);
  assert.equal(youtube.normalizeLimit(999), 300);
  assert.equal(youtube.normalizeLimit(10.4), 10);
  assert.equal(youtube.pluralTracks(1), 'трек');
  assert.equal(youtube.pluralTracks(3), 'трека');
  assert.equal(youtube.pluralTracks(11), 'треков');
  assert.equal(youtube.pluralTracks(21), 'трек');
});
