const list = document.querySelector('#video-list');
const catalogStatus = document.querySelector('#catalog-status');
const refresh = document.querySelector('#refresh');
const player = document.querySelector('#player');
const playerTitle = document.querySelector('#player-title');
const playerStatus = document.querySelector('#player-status');
const retryVideo = document.querySelector('#retry-video');
const placeholder = document.querySelector('#placeholder');
const openTracks = document.querySelector('#open-tracks');
const trackForm = document.querySelector('#track-form');
const trackFields = document.querySelector('#track-fields');
const videoTrack = document.querySelector('#video-track');
const audioTrack = document.querySelector('#audio-track');
const subtitleTrack = document.querySelector('#subtitle-track');
const savedTracks = document.querySelector('#saved-tracks');
const encodingProgress = document.querySelector('#encoding-progress');
const encodingBar = document.querySelector('#encoding-bar');
const encodingDetail = document.querySelector('#encoding-detail');
const resumeSession = document.querySelector('#resume-session');
const continueWatching = document.querySelector('#continue-watching');
const resumeDescription = document.querySelector('#resume-description');
const formatNumber = new Intl.NumberFormat('ru', { maximumFractionDigits: 1 });
let selected = null;
let operation;
let tracks;
let retry;
let catalogItems = [];
let playback;
let savedSession;
let sessionRequest = 0;
let lastCheckpoint = Promise.resolve();
const networkError = 'Не удалось загрузить видео. Проверьте подключение к Windows и повторите попытку.';

function formatSize(size) {
  const units = ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ', 'ПиБ'];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${formatNumber.format(size)} ${units[unit]}`;
}

function showVideoError(message, action = retry) {
  playerStatus.textContent = message;
  retry = action;
  retryVideo.hidden = false;
}

function startOperation(message) {
  operation?.abort();
  encodingProgress.hidden = true;
  const controller = new AbortController();
  operation = controller;
  trackFields.disabled = true;
  openTracks.disabled = true;
  retryVideo.hidden = true;
  playerStatus.textContent = message;
  return controller;
}

function finishOperation(controller) {
  if (operation !== controller) return;
  operation = undefined;
  encodingProgress.hidden = true;
  trackFields.disabled = false;
  openTracks.disabled = false;
}

function apiUrl(video) {
  return `/api/videos/${encodeURIComponent(video.id)}`;
}

function describeTrack(track) {
  return [Number.isInteger(track.index) ? `#${track.index}` : '', track.title,
    track.language === 'und' ? '' : track.language,
    track.width && track.height ? `${track.width}×${track.height}` : ''].filter(Boolean).join(' ');
}

function describePrepared({ tracks }) {
  return [
    `Видео: ${describeTrack(tracks.video)} → H.264`,
    tracks.audio ? `Звук: ${describeTrack(tracks.audio)} → AAC` : 'Без звука',
    tracks.subtitle ? `Субтитры: ${describeTrack(tracks.subtitle)} (встроены в изображение)` : 'Без субтитров',
  ].join(' · ');
}

function showPrepared(video) {
  playerTitle.textContent = video.name;
  savedTracks.hidden = !video.prepared;
  savedTracks.textContent = video.prepared ? `${savedLabel(video)} · ${describePrepared(video.prepared)}` : '';
}

function savedLabel(video) {
  return `Сохранённый MP4${video.sourceFormat ? ` из ${video.sourceFormat}` : ''}`;
}

function trackOptions(select, items, empty, kind) {
  const options = [];
  if (empty) options.push(new Option(empty, ''));
  items.forEach((track, position) => {
    const label = [track.title, track.language === 'und' ? '' : track.language, track.codec,
      track.width && track.height ? `${track.width}×${track.height}` : ''].filter(Boolean).join(' · ');
    const option = new Option(`${position + 1}. ${label || kind}${kind === 'Субтитры' && !track.mode ? ' (не поддерживаются)' : ''}`, track.index);
    option.disabled = kind === 'Субтитры' && !track.mode;
    options.push(option);
  });
  select.replaceChildren(...options);
}

async function readTracks(video, autoPrepare = false) {
  const controller = startOperation('Читаем список дорожек…');
  const again = () => readTracks(video, autoPrepare);
  try {
    const response = await fetch(`${apiUrl(video)}/tracks`, { signal: controller.signal });
    const result = await response.json();
    if (controller.signal.aborted) return;
    if (!response.ok) {
      if (autoPrepare && result.code === 'FFPROBE_MISSING') {
        // FFmpeg alone still supports the original, first-track MKV path.
        openTracks.hidden = false;
        return prepareVideo(video);
      }
      showVideoError(result.error ?? networkError, again);
      return;
    }
    if (!result.video.length) {
      showVideoError('В файле нет доступной видеодорожки.', again);
      return;
    }
    tracks = result;
    trackOptions(videoTrack, result.video, null, 'Видео');
    trackOptions(audioTrack, result.audio, 'Без звука', 'Звук');
    trackOptions(subtitleTrack, result.subtitle, 'Без субтитров', 'Субтитры');
    const saved = video.prepared?.tracks;
    videoTrack.value = String(saved?.video.index ?? (result.video.find((item) => item.default) ?? result.video[0]).index);
    audioTrack.value = String(saved ? (saved.audio?.index ?? '') : ((result.audio.find((item) => item.default) ?? result.audio[0])?.index ?? ''));
    subtitleTrack.value = String(saved?.subtitle?.index ?? '');
    trackForm.hidden = false;
    openTracks.hidden = true;
    playerStatus.textContent = '';
    if (autoPrepare && result.video.length === 1 && result.audio.length <= 1 && !result.subtitle.some((item) => item.mode)) {
      return prepareVideo(video, currentTracks());
    }
    if (autoPrepare) playerStatus.textContent = 'Выберите дорожки и нажмите «Применить дорожки».';
  } catch {
    if (!controller.signal.aborted) showVideoError(networkError, again);
  } finally {
    finishOperation(controller);
  }
}

function currentTracks() {
  return {
    revision: tracks.revision,
    video: Number(videoTrack.value),
    audio: audioTrack.value === '' ? null : Number(audioTrack.value),
    subtitle: subtitleTrack.value === '' ? null : Number(subtitleTrack.value),
  };
}

function formatTime(seconds) {
  const whole = Math.floor(seconds);
  const fields = [Math.floor(whole / 60) % 60, whole % 60].map((part) => String(part).padStart(2, '0'));
  if (whole >= 3600) fields.unshift(String(Math.floor(whole / 3600)));
  return fields.join(':');
}

function sessionLabel(session) {
  savedSession = session;
  resumeSession.hidden = !session;
  resumeDescription.textContent = session ? `${session.video.name} · ${formatTime(session.position)}` : '';
}

async function readSession() {
  const request = ++sessionRequest;
  try {
    await lastCheckpoint;
    const response = await fetch('/api/watch-session', { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return;
    const { session } = await response.json();
    if (request === sessionRequest) sessionLabel(session);
    return session;
  } catch {
    // Session sync is optional; a network problem must not interrupt playback.
  }
}

function checkpoint({ takeOver = false, force = true, keepalive = false } = {}) {
  const state = playback;
  if (!state?.ready || state.source !== player.src || player.error || !state.video.revision ||
      !Number.isFinite(player.currentTime) || (player.seeking && !keepalive)) return;
  if (takeOver && !state.writer) {
    state.writer = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
    state.sequence = 0;
    state.claimed = false;
    state.last = -Infinity;
  }
  if (!state.writer || (!force && (player.paused || performance.now() - state.last < 5000))) return;
  const position = player.ended ? 0 : Math.round(player.currentTime * 1000) / 1000;
  const rate = player.playbackRate;
  if (state.claimed && state.sent?.position === position && state.sent.rate === rate) return;
  if (state.claiming) {
    state.pending = true;
    return;
  }
  const claim = !state.claimed;
  state.claiming = claim;
  state.last = performance.now();
  const sequence = ++state.sequence;
  const writer = state.writer;
  const update = { id: state.video.id, revision: state.video.revision, variant: state.variant ?? null,
    writer, sequence, position, rate, claim };
  state.sent = { position, rate };
  const request = fetch('/api/watch-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Watch-Session': '1' },
    body: JSON.stringify(update), keepalive: true,
  }).then((response) => {
    if (state.writer !== writer || sequence !== state.sequence) return;
    if (response.ok) {
      state.claimed = true;
      if (playback === state) sessionLabel({ video: state.video, position, rate });
    }
    else if (response.status === 409 || response.status === 404) {
      state.writer = undefined;
      if (playback === state) readSession();
    } else state.sent = undefined;
  }).catch(() => {
    if (state.writer === writer && sequence === state.sequence) state.sent = undefined;
  }).finally(() => {
    if (claim) {
      state.claiming = false;
      if (state.pending) {
        state.pending = false;
        if (state.claimed && playback === state) checkpoint();
      }
    }
  });
  lastCheckpoint = request;
}

function showEncodingProgress(progress) {
  encodingProgress.hidden = false;
  if (progress.phase === 'encoding' && progress.percent != null) encodingBar.value = progress.percent;
  else encodingBar.removeAttribute('value');
  if (progress.phase === 'preparing') {
    encodingDetail.textContent = 'Подготавливаем исходный файл…';
  } else if (progress.phase === 'saving') {
    encodingDetail.textContent = 'Сохраняем MP4…';
  } else {
    const processed = formatTime(progress.processed);
    encodingDetail.textContent = progress.percent == null ? `Обработано: ${processed}`
      : `${progress.percent}% · ${processed} / ${formatTime(progress.duration)}`
        + (progress.eta > 0 ? ` · Осталось примерно ${formatTime(progress.eta)}` : '');
  }
}

function watchProgress(video, token, controller) {
  let timer;
  let stopped = false;
  const current = () => !stopped && operation === controller && !controller.signal.aborted;
  async function poll() {
    if (!current()) return;
    try {
      const response = await fetch(`${apiUrl(video)}/progress?token=${token}`, {
        signal: typeof AbortSignal.any === 'function'
          ? AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) : controller.signal,
      });
      if (response.ok) {
        const { progress } = await response.json();
        if (progress && current()) showEncodingProgress(progress);
      }
    } catch {
      // The preparation request reports errors; a failed poll can be retried.
    }
    if (current()) timer = setTimeout(poll, 500);
  }
  timer = setTimeout(poll, 250);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

async function prepareVideo(video, selection) {
  const again = () => prepareVideo(video, selection);
  const controller = startOperation('Подготавливаем выбранные дорожки. Для длинных видео это может занять несколько минут…');
  // getRandomValues also works on the server's plain HTTP LAN address.
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const stopWatching = watchProgress(video, token, controller);
  try {
    const response = await fetch(`${apiUrl(video)}/prepare`, {
      method: 'POST',
      headers: { 'X-Video-Prepare': '1', 'X-Video-Progress': token,
        ...(selection && { 'Content-Type': 'application/json' }) },
      body: selection ? JSON.stringify(selection) : undefined,
      signal: controller.signal,
    });
    const result = response.status === 204 ? {} : await response.json();
    if (controller.signal.aborted) return;
    stopWatching();
    encodingProgress.hidden = true;
    if (!response.ok) {
      showVideoError(result.error ?? networkError, response.status === 409 ? () => readTracks(video) : again);
      return;
    }
    let preparedVideo;
    if (result.prepared) {
      preparedVideo = { id: video.id, revision: video.revision, name: video.name.replace(/\.[^.]+$/, '.mp4'),
        size: result.prepared.size, sourceFormat: video.sourceFormat ?? video.name.split('.').at(-1).toUpperCase(),
        prepared: result.prepared };
      catalogItems = catalogItems.map((item) => item.id === video.id ? preparedVideo : item);
      renderList(catalogItems);
    } else {
      // The legacy FFmpeg-only path returns 204; get its saved metadata from the catalog.
      const items = await loadCatalog();
      if (controller.signal.aborted) return;
      preparedVideo = items?.find((item) => item.id === video.id && item.prepared);
    }
    selected = preparedVideo ?? video;
    showPrepared(selected);
    const time = player.hasAttribute('src') ? player.currentTime : 0;
    const autoplay = !player.hasAttribute('src') || !player.paused;
    playSource(selected, selected.prepared?.variant, time, autoplay, again, { saveOnLoad: !autoplay });
  } catch {
    if (!controller.signal.aborted) showVideoError(networkError, again);
  } finally {
    stopWatching();
    finishOperation(controller);
  }
}

function selectVideo(video, resume) {
  operation?.abort();
  operation = undefined;
  encodingProgress.hidden = true;
  tracks = undefined;
  retry = undefined;
  selected = video;
  for (const button of list.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.id === video.id));
  }
  showPrepared(video);
  playerStatus.textContent = '';
  retryVideo.hidden = true;
  trackForm.hidden = true;
  trackFields.disabled = false;
  openTracks.disabled = false;
  const isMkv = !video.prepared && /\.mkv$/i.test(video.name);
  openTracks.hidden = isMkv;
  openTracks.textContent = video.prepared ? 'Изменить дорожки' : 'Выбрать дорожки';
  if (isMkv) {
    playback = undefined;
    player.removeAttribute('src');
    player.load();
    player.hidden = true;
    placeholder.hidden = true;
    readTracks(video, true);
  } else {
    playSource(video, video.prepared?.variant, resume?.position ?? 0, true, async () => {
      const items = await loadCatalog();
      if (selected?.id !== video.id) return;
      const current = items?.find((item) => item.id === video.id);
      if (current) selectVideo(current);
    }, { rate: resume?.rate });
  }
}

function playSource(video, variant, time, autoplay, again, { rate = player.playbackRate, saveOnLoad = false } = {}) {
  retry = again;
  playerStatus.textContent = '';
  placeholder.hidden = true;
  player.hidden = false;
  const query = variant ? `?variant=${encodeURIComponent(variant)}` : /\.mp4$/i.test(video.name) ? '?original=1' : '';
  player.src = `${apiUrl(video)}/content${query}`;
  const source = player.src;
  const state = playback = { video, variant, source, ready: false };
  player.addEventListener('loadedmetadata', () => {
    if (playback !== state || player.src !== source) return;
    player.playbackRate = rate;
    if (time > 0) player.currentTime = Math.min(time, player.duration);
    const ready = () => {
      if (playback !== state) return;
      state.ready = true;
      if (saveOnLoad || !player.paused) checkpoint({ takeOver: true });
    };
    if (player.seeking) player.addEventListener('seeked', ready, { once: true });
    else ready();
  }, { once: true });
  if (autoplay) player.play().catch((error) => {
    if (player.src === source && !player.error && error.name === 'NotAllowedError' && !operation) {
      playerStatus.textContent = 'Видео готово. Нажмите кнопку воспроизведения в плеере.';
    }
  });
}

function renderList(videos) {
  const fragment = document.createDocumentFragment();
  for (const video of videos) {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.id = video.id;
    button.setAttribute('aria-pressed', String(selected?.id === video.id));
    const name = document.createElement('span');
    name.textContent = video.name;
    const size = document.createElement('span');
    size.className = 'file-size';
    size.textContent = `${video.prepared ? `${savedLabel(video)} · ` : ''}${formatSize(video.size)}`;
    button.append(name, size);
    if (video.prepared) {
      const info = document.createElement('span');
      info.className = 'file-tracks';
      info.textContent = describePrepared(video.prepared);
      button.append(info);
    }
    button.addEventListener('click', () => selectVideo(video));
    row.append(button);
    fragment.append(row);
  }
  list.replaceChildren(fragment);
}

async function loadCatalog() {
  refresh.disabled = true;
  catalogStatus.textContent = 'Загружаем каталог…';
  try {
    const response = await fetch('/api/videos', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('catalog');
    const videos = await response.json();
    catalogItems = videos;
    renderList(catalogItems);
    catalogStatus.textContent = videos.length
      ? `Файлов: ${formatNumber.format(videos.length)}`
      : 'В папке нет файлов MP4 или MKV. Добавьте видео на Windows и обновите список.';
    return videos;
  } catch {
    catalogStatus.textContent = 'Не удалось загрузить каталог. Проверьте, что сервер Windows работает, и нажмите «Обновить».';
  } finally {
    refresh.disabled = false;
  }
}

player.addEventListener('error', async () => {
  if (operation || !selected || !player.hasAttribute('src') || !player.error) return;
  const source = player.src;
  const mediaError = player.error;
  if (mediaError.code === MediaError.MEDIA_ERR_ABORTED) return;
  if (mediaError.code === MediaError.MEDIA_ERR_NETWORK) return showVideoError(networkError);
  showVideoError('Видео не воспроизводится. Для Safari нужен MP4 с H.264/AAC; проверьте также, что файл не повреждён.');
  // Safari can report a missing or inaccessible URL as an unsupported source.
  try {
    const response = await fetch(source, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (player.src !== source || player.error !== mediaError) return;
    if (response.status === 404) showVideoError('Файл больше недоступен. Обновите каталог и выберите видео заново.');
    else if (response.status === 409) showVideoError('Сохранённая версия больше недоступна. Повторите загрузку.');
    else if (!response.ok) showVideoError(networkError);
  } catch {
    if (player.src === source && player.error === mediaError) showVideoError(networkError);
  }
});

player.addEventListener('playing', () => {
  if (operation) return;
  playerStatus.textContent = '';
  retryVideo.hidden = true;
});

player.addEventListener('play', () => checkpoint({ takeOver: true }));
for (const event of ['pause', 'seeked', 'ratechange', 'ended']) {
  player.addEventListener(event, () => checkpoint({ keepalive: true }));
}
player.addEventListener('timeupdate', () => checkpoint({ force: false }));
window.addEventListener('pagehide', () => checkpoint({ keepalive: true }));
window.addEventListener('pageshow', readSession);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) checkpoint({ keepalive: true });
  else readSession();
});

continueWatching.addEventListener('click', async () => {
  continueWatching.disabled = true;
  const before = selected;
  try {
    const latest = await readSession();
    const resume = latest === undefined ? savedSession : latest;
    if (resume && before === selected) selectVideo(resume.video, resume);
  } finally {
    continueWatching.disabled = false;
  }
});
refresh.addEventListener('click', () => { loadCatalog(); readSession(); });
openTracks.addEventListener('click', () => { if (selected) readTracks(selected); });
trackForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (selected && tracks && !operation) prepareVideo(selected, currentTracks());
});
retryVideo.addEventListener('click', () => retry?.());
loadCatalog();
readSession();
