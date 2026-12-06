const SPINE_PALETTE = [
  "#1e293b", "#7c2d12", "#14532d", "#312e81", "#581c87",
  "#831843", "#1e3a5f", "#3f3f46", "#713f12", "#0f4c5c",
  "#4a1d1f", "#1b4332", "#2b2d42", "#5f0f40", "#3d405b",
];

const DEFAULT_COVER =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
      <rect width="400" height="400" fill="#1c1512"/>
      <circle cx="200" cy="200" r="145" fill="#0d0d0d" stroke="#2c2c2c" stroke-width="4"/>
      <circle cx="200" cy="200" r="110" fill="none" stroke="#222" stroke-width="2"/>
      <circle cx="200" cy="200" r="78" fill="none" stroke="#222" stroke-width="2"/>
      <circle cx="200" cy="200" r="52" fill="#ea580c"/>
      <circle cx="200" cy="200" r="10" fill="#1c1512"/>
    </svg>`
  );

const state = {
  tracks: [],
  albums: [],
  filteredAlbums: [],
  genres: [],
  activeGenre: "ALL",
  activeView: "shelf", // shelf | crate | player
  selectedIndex: 0,

  // Player state
  currentAlbum: null,
  currentTrackIndex: 0,
  isPlaying: false,
  continuousPlay: true,
  shuffleMode: false,
  vinylAngle: 0,
  vinylSpeed: 0,
  rightTab: "sleeve", // sleeve | tracklist | allmusic | video
  isDraggingNeedle: false,
  ytSearchLimit: 30,

  // Web Audio VU meter
  audioCtx: null,
  analyser: null,
  audioSource: null,
  vuData: null,

  // Downloader / Upload modal
  modalMode: "youtube", // youtube | upload
  selectedYtItem: null,
  selectedCoverUrl: "",
  uploadCoverUrl: "",
  editAlbumTarget: null,
  editCoverUrl: "",

  // Tasks
  localTasks: [],
  lastDoneTasks: new Set(),
};

const $ = (id) => document.getElementById(id);

function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function hashStr(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function pickSpineColor(key) {
  return SPINE_PALETTE[hashStr(key) % SPINE_PALETTE.length];
}

function showToast(msg) {
  const container = $("toastContainer");
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(8px)";
    el.style.transition = "all 0.25s";
    setTimeout(() => el.remove(), 260);
  }, 3600);
}

// =========================================================
// BACKEND URL HELPER (Auto-detects localhost or configured URL)
// =========================================================
function getBackendUrl() {
  const saved = (localStorage.getItem("vv_backend_url") || "").trim().replace(/\/+$/, "");
  if (saved) return saved;
  const cfg = (window.VINYLVAULT_CONFIG?.YOUTUBE_BACKEND_URL || "").trim().replace(/\/+$/, "");
  if (cfg) return cfg;
  if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
    return location.origin;
  }
  return "";
}

function updateBackendHints() {
  const banner = $("backendWarningBanner");
  if (banner) banner.classList.add("hidden");
  const note = $("gateBackendNote");
  if (note) note.textContent = "Tu música y videos se guardan en tu propio Google Drive.";
}

// =========================================================
// VISUAL THEMES (Normal, Rockero, Metalero, Hip-Hop, Jazz, Synthwave)
// =========================================================
function applyTheme(theme) {
  const t = theme || "normal";
  document.body.dataset.theme = t;
  localStorage.setItem("vv_theme", t);
  document.querySelectorAll(".theme-card").forEach((c) => {
    c.classList.toggle("active", c.dataset.theme === t);
  });
}

function initTheme() {
  const saved = localStorage.getItem("vv_theme") || "normal";
  applyTheme(saved);
}

// =========================================================
// GOOGLE SIGN-IN (FRIENDLY CONSENT -> DIRECT REDIRECT) & DRIVE SYNC
// =========================================================
function handleGoogleLogin() {
  if (!window.driveStorage.getClientId()) {
    showToast("Aún falta configurar el Client ID de Google de la app.");
    openSettingsModal();
    return;
  }
  $("driveConsentModal").classList.remove("hidden");
}

function proceedToGoogleRedirect() {
  $("driveConsentModal").classList.add("hidden");
  try {
    window.driveStorage.redirectToGoogleLogin();
  } catch (err) {
    showToast(`No se pudo abrir Google: ${err.message}`);
  }
}

function handleGoogleLogout() {
  window.driveStorage.signOut();
  state.tracks = [];
  state.albums = [];
  state.filteredAlbums = [];
  state.currentAlbum = null;
  $("audioPlayer").pause();
  $("videoPlayer").pause();
  setPlayingState(false);
  updateAuthUi();
  applyFilter();
  showToast("Sesión de Google cerrada.");
}

function updateAuthUi() {
  const signedIn = window.driveStorage.isSignedIn();
  const user = window.driveStorage.user;

  $("googleAuthBtn").classList.toggle("hidden", signedIn);
  $("userChip").classList.toggle("hidden", !signedIn);

  if (signedIn && user) {
    $("userEmail").textContent = user.email || user.name || "Google Drive";
    $("userAvatar").src = user.picture || DEFAULT_COVER;
    $("loginGate").classList.add("hidden");
  } else {
    $("libraryStats").textContent = "Conecta tu Google Drive";
    $("loginGate").classList.remove("hidden");
    $("emptyState").classList.add("hidden");
  }
}

// =========================================================
// LIBRARY (STORED IN USER'S GOOGLE DRIVE)
// =========================================================
function buildAlbumsFromTracks(tracks) {
  const map = new Map();
  for (const t of tracks) {
    const albumName = (t.album || t.title || "Singles").trim();
    const artistName = (t.artist || "Artista Desconocido").trim();
    const key = `${artistName.toLowerCase()}::${albumName.toLowerCase()}`;
    if (!map.has(key)) {
      map.set(key, {
        id: hashStr(key).toString(16),
        album: albumName,
        artist: artistName,
        genre: t.genre || "General",
        year: t.year || "",
        cover_drive_id: t.cover_drive_id || null,
        cover_url: t.cover_url || null,
        spine_color: t.spine_color || pickSpineColor(key),
        added_at: t.added_at || "",
        tracks: [],
      });
    }
    const alb = map.get(key);
    if (!alb.cover_drive_id && t.cover_drive_id) alb.cover_drive_id = t.cover_drive_id;
    if (!alb.cover_url && t.cover_url) alb.cover_url = t.cover_url;
    if (!alb.year && t.year) alb.year = t.year;
    if ((t.added_at || "") > (alb.added_at || "")) alb.added_at = t.added_at || alb.added_at;
    alb.tracks.push(t);
  }

  const albums = Array.from(map.values());
  for (const alb of albums) {
    alb.tracks.sort((a, b) => (a.added_at || "").localeCompare(b.added_at || ""));
    alb.has_mp3 = alb.tracks.some((tr) => Boolean(tr.mp3_drive_id || tr.mp3_url));
    alb.has_video = alb.tracks.some((tr) => Boolean(tr.video_drive_id || tr.video_url));
  }
  albums.sort((a, b) => (b.added_at || "").localeCompare(a.added_at || ""));
  return albums;
}

async function resolveCoverUrl(alb) {
  if (alb.cover_drive_id && window.driveStorage.isSignedIn()) {
    try {
      return await window.driveStorage.getFileBlobUrl(alb.cover_drive_id);
    } catch {
      return alb.cover_url || DEFAULT_COVER;
    }
  }
  return alb.cover_url || DEFAULT_COVER;
}

async function loadLibraryFromDrive() {
  if (!window.driveStorage.isSignedIn()) {
    updateAuthUi();
    return;
  }
  try {
    const db = await window.driveStorage.loadLibraryJson();
    state.tracks = db.tracks || [];
    state.albums = buildAlbumsFromTracks(state.tracks);
    state.genres = Array.from(new Set(state.albums.map((a) => a.genre).filter(Boolean))).sort();

    // Resolve cover blob URLs from user's Drive
    await Promise.all(
      state.albums.map(async (alb) => {
        alb.resolved_cover = await resolveCoverUrl(alb);
      })
    );

    const mp3Count = state.tracks.filter((t) => t.mp3_drive_id || t.mp3_url).length;
    const vidCount = state.tracks.filter((t) => t.video_drive_id || t.video_url).length;
    $("libraryStats").textContent = `${state.albums.length} discos · ${mp3Count} MP3 · ${vidCount} videos`;

    renderGenreBar();
    applyFilter();
    renderAllMusicList();

    if (state.currentAlbum) {
      const updated = state.albums.find((a) => a.id === state.currentAlbum.id);
      if (updated) {
        state.currentAlbum = updated;
        if (state.currentTrackIndex >= updated.tracks.length) {
          state.currentTrackIndex = Math.max(0, updated.tracks.length - 1);
        }
        renderPlayerAlbumDetails();
      }
    }
  } catch (err) {
    console.error("Error cargando biblioteca de Drive:", err);
    showToast(`Error leyendo tu Google Drive: ${err.message}`);
  }
}

async function persistTracksToDrive() {
  await window.driveStorage.saveLibraryJson({ tracks: state.tracks });
  await loadLibraryFromDrive();
}

function renderGenreBar() {
  const bar = $("genreBar");
  const allGenres = ["ALL", ...state.genres];
  bar.innerHTML = "";
  allGenres.forEach((g) => {
    const btn = document.createElement("button");
    btn.className = `genre-pill ${state.activeGenre === g ? "active" : ""}`;
    btn.textContent = g === "ALL" ? "Todos" : g;
    btn.onclick = () => {
      state.activeGenre = g;
      state.selectedIndex = 0;
      renderGenreBar();
      applyFilter();
    };
    bar.appendChild(btn);
  });
}

function applyFilter() {
  if (state.activeGenre === "ALL") {
    state.filteredAlbums = [...state.albums];
  } else {
    state.filteredAlbums = state.albums.filter((a) => a.genre === state.activeGenre);
  }
  if (state.selectedIndex >= state.filteredAlbums.length) {
    state.selectedIndex = Math.max(0, state.filteredAlbums.length - 1);
  }

  const signedIn = window.driveStorage.isSignedIn();
  $("loginGate").classList.toggle("hidden", signedIn);
  $("emptyState").classList.toggle("hidden", !signedIn || state.albums.length > 0 || state.activeView === "player");

  renderShelf();
  renderCrate();
}

// =========================================================
// VIEW SWITCHING
// =========================================================
function switchView(view) {
  state.activeView = view;
  document.querySelectorAll(".view-btn, .mob-nav-btn[data-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === view);
  });
  $("shelfView").classList.toggle("active", view === "shelf");
  $("crateView").classList.toggle("active", view === "crate");
  $("playerView").classList.toggle("active", view === "player");

  const signedIn = window.driveStorage.isSignedIn();
  $("emptyState").classList.toggle("hidden", !signedIn || state.albums.length > 0 || view === "player");

  if (view === "player" && !state.currentAlbum && state.filteredAlbums.length > 0) {
    loadAlbumIntoPlayer(state.filteredAlbums[state.selectedIndex], 0, false);
  }
}

// =========================================================
// VIEW 1: 3D VINYL SHELF
// =========================================================
function renderShelf() {
  const row = $("shelfRow");
  row.innerHTML = "";

  if (state.filteredAlbums.length === 0) {
    $("shelfTitle").textContent = "Sin discos en tu estantería";
    $("shelfArtist").textContent = "—";
    $("shelfYear").textContent = "";
    $("shelfGenre").textContent = "";
    $("shelfBadges").innerHTML = "";
    return;
  }

  state.filteredAlbums.forEach((alb, idx) => {
    const rec = document.createElement("div");
    rec.className = `shelf-record ${idx === state.selectedIndex ? "selected" : ""}`;
    rec.innerHTML = `
      <div class="spine" style="background: linear-gradient(180deg, ${alb.spine_color}, #0f0f12);">
        <span class="spine-text">${escapeHtml(alb.artist)} — ${escapeHtml(alb.album)}</span>
      </div>
      <div class="front-cover">
        <img src="${alb.resolved_cover || DEFAULT_COVER}" alt="${escapeHtml(alb.album)}" loading="lazy" />
      </div>
    `;
    rec.onclick = () => {
      if (state.selectedIndex === idx) {
        openInspectModal(alb);
      } else {
        state.selectedIndex = idx;
        renderShelf();
        renderCrate();
      }
    };
    rec.ondblclick = () => loadAlbumIntoPlayer(alb, 0, true);
    row.appendChild(rec);
  });

  const sel = state.filteredAlbums[state.selectedIndex];
  $("shelfArtist").textContent = sel.artist;
  $("shelfTitle").textContent = sel.album;
  $("shelfYear").textContent = sel.year || "";
  $("shelfGenre").textContent = sel.genre || "General";

  const badges = [];
  badges.push(`<span class="format-badge tracks">${sel.tracks.length} ${sel.tracks.length === 1 ? "pista" : "pistas"}</span>`);
  if (sel.has_mp3) badges.push(`<span class="format-badge mp3">MP3 · DRIVE</span>`);
  if (sel.has_video) badges.push(`<span class="format-badge mp4">VIDEO MP4 · DRIVE</span>`);
  $("shelfBadges").innerHTML = badges.join("");
}

function moveShelf(delta) {
  if (!state.filteredAlbums.length) return;
  state.selectedIndex = (state.selectedIndex + delta + state.filteredAlbums.length) % state.filteredAlbums.length;
  renderShelf();
  renderCrate();
}

// =========================================================
// VIEW 2: RECORD CRATE
// =========================================================
function renderCrate() {
  const stack = $("crateStack");
  stack.innerHTML = "";
  const list = state.filteredAlbums;
  if (!list.length) return;

  for (let offset = 6; offset >= -1; offset--) {
    const idx = state.selectedIndex + offset;
    if (idx < 0 || idx >= list.length) continue;
    const alb = list[idx];
    const item = document.createElement("div");
    item.className = "crate-item";
    item.innerHTML = `
      <div class="crate-tab">${escapeHtml(alb.artist)}</div>
      <img src="${alb.resolved_cover || DEFAULT_COVER}" alt="${escapeHtml(alb.album)}" />
    `;

    if (offset < 0) {
      item.style.transform = `translateY(170px) rotateX(-75deg) scale(1.06)`;
      item.style.opacity = "0";
      item.style.pointerEvents = "none";
      item.style.zIndex = 35;
    } else if (offset === 0) {
      item.style.transform = `translateY(26px) translateZ(40px) scale(1)`;
      item.style.opacity = "1";
      item.style.zIndex = 30;
      item.onclick = () => openInspectModal(alb);
    } else {
      const y = 26 - offset * 24;
      const scale = 1 - offset * 0.055;
      const brightness = Math.max(0.45, 1 - offset * 0.11);
      item.style.transform = `translateY(${y}px) scale(${scale})`;
      item.style.filter = `brightness(${brightness})`;
      item.style.zIndex = 30 - offset;
      item.onclick = () => {
        state.selectedIndex = idx;
        renderCrate();
        renderShelf();
      };
    }
    stack.appendChild(item);
  }
}

// =========================================================
// INSPECT 3D MODAL
// =========================================================
let inspectAlbumRef = null;

function openInspectModal(alb) {
  inspectAlbumRef = alb;
  const cover = alb.resolved_cover || DEFAULT_COVER;
  $("inspectBackdrop").style.backgroundImage = `url('${cover}')`;
  $("inspectCoverImg").src = cover;
  $("inspectBackBlur").style.backgroundImage = `url('${cover}')`;
  $("inspectArtist").textContent = alb.artist;
  $("inspectAlbum").textContent = alb.album;
  $("inspectYear").textContent = [alb.year, alb.genre].filter(Boolean).join(" · ");
  $("inspectCard").classList.remove("flipped");

  const listEl = $("inspectTracklist");
  listEl.innerHTML = "";
  alb.tracks.forEach((tr, i) => {
    const row = document.createElement("div");
    row.className = "track-row";
    row.innerHTML = `
      <div class="track-row-left">
        <span class="track-num">${i + 1}.</span>
        <span class="track-name">${escapeHtml(tr.title)}</span>
      </div>
      <div class="track-row-right">
        ${tr.mp3_drive_id ? `<span class="mini-tag mp3">MP3</span>` : ""}
        ${tr.video_drive_id ? `<span class="mini-tag mp4">MP4</span>` : ""}
        <span class="track-dur">${fmtTime(tr.duration)}</span>
      </div>
    `;
    row.onclick = (e) => {
      e.stopPropagation();
      closeInspectModal();
      loadAlbumIntoPlayer(alb, i, true);
    };
    listEl.appendChild(row);
  });

  $("inspectModal").classList.remove("hidden");
}

function closeInspectModal() {
  $("inspectModal").classList.add("hidden");
}

// =========================================================
// VIEW 3: INTERACTIVE TURNTABLE PLAYER (Streams from Google Drive)
// =========================================================
function initVuMeterLeds() {
  const container = $("vuLeds");
  container.innerHTML = "";
  for (let i = 0; i < 16; i++) {
    const led = document.createElement("div");
    const color = i >= 13 ? "red" : i >= 10 ? "yellow" : "green";
    led.className = `vu-led ${color}`;
    container.appendChild(led);
  }
}

function ensureAudioAnalyser() {
  if (state.audioCtx) {
    if (state.audioCtx.state === "suspended") state.audioCtx.resume().catch(() => {});
    return;
  }
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new AudioCtx();
    state.analyser = state.audioCtx.createAnalyser();
    state.analyser.fftSize = 128;
    state.analyser.smoothingTimeConstant = 0.78;
    state.audioSource = state.audioCtx.createMediaElementSource($("audioPlayer"));
    state.audioSource.connect(state.analyser);
    state.analyser.connect(state.audioCtx.destination);
    state.vuData = new Uint8Array(state.analyser.frequencyBinCount);
  } catch {}
}

function loadAlbumIntoPlayer(album, trackIndex = 0, autoPlay = true) {
  state.currentAlbum = album;
  state.currentTrackIndex = Math.min(trackIndex, Math.max(0, album.tracks.length - 1));
  switchView("player");
  renderPlayerAlbumDetails();
  loadTrack(state.currentTrackIndex, autoPlay);
}

function renderPlayerAlbumDetails() {
  const alb = state.currentAlbum;
  if (!alb) return;
  const cover = alb.resolved_cover || DEFAULT_COVER;
  $("playerCoverImg").src = cover;
  $("vinylLabelImg").src = cover;
  $("backBgBlur").style.backgroundImage = `url('${cover}')`;
  $("backArtist").textContent = alb.artist;
  $("backAlbum").textContent = alb.album;
  $("backYear").textContent = alb.year || "";
  $("backGenre").textContent = alb.genre || "";

  const grooves = $("vinylGrooves");
  grooves.innerHTML = "";
  const count = alb.tracks.length;
  for (let i = 0; i < count; i++) {
    const pct = 92 - (i / Math.max(count, 1)) * 50;
    const ring = document.createElement("div");
    ring.className = "track-groove-ring";
    ring.style.width = `${pct}%`;
    ring.style.height = `${pct}%`;
    grooves.appendChild(ring);
  }
  renderPlayerTracklist();
}

function renderPlayerTracklist() {
  const alb = state.currentAlbum;
  if (!alb) return;
  const listEl = $("playerTracklist");
  listEl.innerHTML = "";
  alb.tracks.forEach((tr, idx) => {
    const row = document.createElement("div");
    row.className = `track-row ${idx === state.currentTrackIndex ? "active" : ""}`;
    row.innerHTML = `
      <div class="track-row-left">
        <span class="track-num">${idx + 1}.</span>
        <span class="track-name">${escapeHtml(tr.title)}</span>
      </div>
      <div class="track-row-right">
        ${tr.mp3_drive_id ? `<span class="mini-tag mp3">MP3</span>` : ""}
        ${tr.video_drive_id ? `<span class="mini-tag mp4">MP4</span>` : ""}
        <span class="track-dur">${fmtTime(tr.duration)}</span>
        <button class="track-del-btn" title="Eliminar pista de tu Drive">🗑</button>
      </div>
    `;
    row.onclick = (e) => {
      if (e.target.closest(".track-del-btn")) return;
      loadTrack(idx, true);
    };
    row.querySelector(".track-del-btn").onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`¿Eliminar "${tr.title}" de tu Google Drive?`)) return;
      if (tr.mp3_drive_id) await window.driveStorage.deleteFile(tr.mp3_drive_id);
      if (tr.video_drive_id) await window.driveStorage.deleteFile(tr.video_drive_id);
      state.tracks = state.tracks.filter((x) => x.id !== tr.id);
      await persistTracksToDrive();
      showToast(`Eliminada de tu Google Drive: ${tr.title}`);
    };
    listEl.appendChild(row);
  });
}

async function loadTrack(idx, autoPlay = true) {
  const alb = state.currentAlbum;
  if (!alb || !alb.tracks.length) return;
  state.currentTrackIndex = ((idx % alb.tracks.length) + alb.tracks.length) % alb.tracks.length;
  const tr = alb.tracks[state.currentTrackIndex];

  $("lcdText").textContent = `Cargando de Drive: ${state.currentTrackIndex + 1}. ${tr.title}...`;
  $("videoTrackLabel").textContent = `${alb.artist} — ${tr.title}`;
  renderPlayerTracklist();

  const audio = $("audioPlayer");
  const video = $("videoPlayer");
  audio.pause();
  video.pause();

  try {
    let mp3BlobUrl = null;
    let videoBlobUrl = null;

    if (tr.mp3_drive_id) {
      mp3BlobUrl = await window.driveStorage.getFileBlobUrl(tr.mp3_drive_id);
    }
    if (tr.video_drive_id) {
      videoBlobUrl = await window.driveStorage.getFileBlobUrl(tr.video_drive_id);
    }

    $("lcdText").textContent = `${state.currentTrackIndex + 1}. ${tr.title}`;
    renderAllMusicList();

    if (videoBlobUrl) {
      video.src = videoBlobUrl;
      $("noVideoBox").classList.add("hidden");
      video.classList.remove("hidden");
    } else {
      video.removeAttribute("src");
      video.load();
      $("noVideoBox").classList.remove("hidden");
      video.classList.add("hidden");
    }

    const audioSrc = mp3BlobUrl || videoBlobUrl || "";
    if (audioSrc) {
      audio.src = audioSrc;
      audio.volume = parseFloat($("volumeSlider").value);
      if (autoPlay) {
        if (state.rightTab === "video" && videoBlobUrl) {
          video.currentTime = 0;
          video.play().catch(() => {});
          setPlayingState(true);
        } else {
          ensureAudioAnalyser();
          audio.play().then(() => setPlayingState(true)).catch(() => setPlayingState(false));
        }
      } else {
        setPlayingState(false);
      }
    }
    updateTonearmAngle();
  } catch (err) {
    $("lcdText").textContent = `Error cargando pista`;
    showToast(`Error reproduciendo desde Drive: ${err.message}`);
  }
}

function updateMediaSession(playing) {
  const alb = state.currentAlbum;
  const tr = alb?.tracks[state.currentTrackIndex];
  const title = tr?.title || "TocaDiscoIngeniero";
  const artist = alb?.artist || "Creado por Cristopher Maciel";
  const album = alb?.album || "TocaDiscoIngeniero";
  const artwork = alb?.resolved_cover || "./icon-512.png";

  if ("mediaSession" in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title,
        artist,
        album,
        artwork: [{ src: artwork, sizes: "512x512", type: "image/jpeg" }],
      });
      navigator.mediaSession.playbackState = playing ? "playing" : "paused";
      navigator.mediaSession.setActionHandler("play", () => { if (!state.isPlaying) togglePlayPause(); });
      navigator.mediaSession.setActionHandler("pause", () => { if (state.isPlaying) togglePlayPause(); });
      navigator.mediaSession.setActionHandler("previoustrack", () => playPrevTrack());
      navigator.mediaSession.setActionHandler("nexttrack", () => playNextTrack());
    } catch {}
  }

  // Notify native Android APK foreground service so music keeps playing in background!
  if (window.TocaDiscoAndroid && typeof window.TocaDiscoAndroid.onPlaybackState === "function") {
    try {
      window.TocaDiscoAndroid.onPlaybackState(Boolean(playing), String(title), String(artist));
    } catch {}
  }
}

function setPlayingState(playing) {
  state.isPlaying = playing;
  $("lcdDot").classList.toggle("playing", playing);
  $("startLed").classList.toggle("on", playing);
  updateTonearmAngle();
  updateMediaSession(playing);
}

function togglePlayPause() {
  const alb = state.currentAlbum;
  if (!alb || !alb.tracks.length) return;
  const tr = alb.tracks[state.currentTrackIndex];
  const audio = $("audioPlayer");
  const video = $("videoPlayer");

  if (state.rightTab === "video" && tr.video_drive_id) {
    if (video.paused) {
      audio.pause();
      video.play().catch(() => {});
      setPlayingState(true);
    } else {
      video.pause();
      setPlayingState(false);
    }
    return;
  }

  if (audio.paused) {
    ensureAudioAnalyser();
    audio.play().then(() => setPlayingState(true)).catch(() => {});
  } else {
    audio.pause();
    setPlayingState(false);
  }
}

// =========================================================
// INTERACTIVE NEEDLE ("Move the needle to change tracks")
// =========================================================
const ANGLE_REST = 2;
const ANGLE_OUTER = 22;
const ANGLE_INNER = 43;

function updateTonearmAngle() {
  if (state.isDraggingNeedle) return;
  const arm = $("tonearmArm");
  if (!state.currentAlbum || (!state.isPlaying && $("audioPlayer").currentTime === 0)) {
    arm.style.transform = `translate(-50%, 0) rotate(${ANGLE_REST}deg)`;
    return;
  }
  const alb = state.currentAlbum;
  const totalTracks = Math.max(alb.tracks.length, 1);
  const media = state.rightTab === "video" && !$("videoPlayer").paused ? $("videoPlayer") : $("audioPlayer");
  const dur = media.duration || alb.tracks[state.currentTrackIndex]?.duration || 1;
  const frac = Math.min(1, Math.max(0, (media.currentTime || 0) / dur));
  const overallProgress = (state.currentTrackIndex + frac) / totalTracks;
  const angle = ANGLE_OUTER + overallProgress * (ANGLE_INNER - ANGLE_OUTER);
  arm.style.transform = `translate(-50%, 0) rotate(${angle.toFixed(2)}deg)`;
}

async function applyVinylProgress(overallProgress) {
  const alb = state.currentAlbum;
  if (!alb || !alb.tracks.length) return;
  const clamped = Math.min(0.999, Math.max(0, overallProgress));
  const totalTracks = alb.tracks.length;
  const scaled = clamped * totalTracks;
  const targetTrack = Math.min(totalTracks - 1, Math.floor(scaled));
  const trackFrac = scaled - targetTrack;

  if (targetTrack !== state.currentTrackIndex) {
    await loadTrack(targetTrack, true);
  }
  const activeMedia =
    state.rightTab === "video" && alb.tracks[targetTrack]?.video_drive_id ? $("videoPlayer") : $("audioPlayer");

  const doSeek = () => {
    const dur = activeMedia.duration || alb.tracks[targetTrack]?.duration || 0;
    if (dur > 0) activeMedia.currentTime = dur * trackFrac;
  };
  if (activeMedia.readyState >= 1) doSeek();
  else activeMedia.addEventListener("loadedmetadata", doSeek, { once: true });

  if (activeMedia.paused) {
    if (activeMedia === $("audioPlayer")) ensureAudioAnalyser();
    activeMedia.play().then(() => setPlayingState(true)).catch(() => {});
  }
}

function setupInteractiveNeedle() {
  const platter = $("platterArea");
  platter.addEventListener("click", (e) => {
    if (!state.currentAlbum) return;
    const rect = platter.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dist = Math.hypot(e.clientX - cx, e.clientY - cy);
    const maxR = rect.width * 0.46;
    const minR = rect.width * 0.17;
    if (dist < minR || dist > maxR) return;
    const overallProgress = (maxR - dist) / (maxR - minR);
    applyVinylProgress(overallProgress);
  });

  const headshell = $("tonearmHeadshell");
  const arm = $("tonearmArm");
  let draggedProgress = 0;

  headshell.addEventListener("pointerdown", (e) => {
    if (!state.currentAlbum) return;
    e.preventDefault();
    e.stopPropagation();
    state.isDraggingNeedle = true;
    arm.classList.add("dragging");
    headshell.setPointerCapture(e.pointerId);
  });

  window.addEventListener("pointermove", (e) => {
    if (!state.isDraggingNeedle) return;
    const pivotRect = arm.parentElement.getBoundingClientRect();
    const px = pivotRect.left + pivotRect.width / 2;
    const py = pivotRect.top + pivotRect.height / 2;
    const dx = e.clientX - px;
    const dy = e.clientY - py;
    let deg = Math.atan2(-dx, dy) * (180 / Math.PI);
    deg = Math.max(ANGLE_OUTER, Math.min(ANGLE_INNER, deg));
    arm.style.transform = `translate(-50%, 0) rotate(${deg.toFixed(2)}deg)`;
    draggedProgress = (deg - ANGLE_OUTER) / (ANGLE_INNER - ANGLE_OUTER);

    const alb = state.currentAlbum;
    if (alb && alb.tracks.length) {
      const previewIdx = Math.min(alb.tracks.length - 1, Math.floor(draggedProgress * alb.tracks.length));
      $("lcdText").textContent = `⟶ ${previewIdx + 1}. ${alb.tracks[previewIdx].title}`;
    }
  });

  window.addEventListener("pointerup", () => {
    if (!state.isDraggingNeedle) return;
    state.isDraggingNeedle = false;
    arm.classList.remove("dragging");
    applyVinylProgress(draggedProgress);
  });
}

function animationLoop() {
  const targetSpeed = state.isPlaying ? 1.8 : 0;
  state.vinylSpeed += (targetSpeed - state.vinylSpeed) * 0.08;
  if (state.vinylSpeed > 0.01) {
    state.vinylAngle = (state.vinylAngle + state.vinylSpeed) % 360;
    $("vinylDisc").style.transform = `rotate(${state.vinylAngle.toFixed(2)}deg)`;
  }

  const leds = $("vuLeds").children;
  let level = 0;
  if (state.isPlaying) {
    if (state.analyser && state.vuData && !$("audioPlayer").paused) {
      state.analyser.getByteFrequencyData(state.vuData);
      let sum = 0;
      for (let i = 0; i < 24; i++) sum += state.vuData[i];
      level = Math.min(1, (sum / (24 * 255)) * 1.65);
    } else if (!$("videoPlayer").paused) {
      level = 0.35 + Math.abs(Math.sin(performance.now() * 0.009)) * 0.45;
    }
  }
  const litCount = Math.round(level * leds.length);
  for (let i = 0; i < leds.length; i++) {
    leds[i].classList.toggle("on", i < litCount);
  }
  requestAnimationFrame(animationLoop);
}

function getFlatLibraryQueue() {
  const queue = [];
  const sourceAlbums = state.filteredAlbums.length ? state.filteredAlbums : state.albums;
  for (const alb of sourceAlbums) {
    alb.tracks.forEach((tr, trackIdx) => {
      queue.push({ album: alb, track: tr, trackIdx });
    });
  }
  return queue;
}

function playNextTrack() {
  const queue = getFlatLibraryQueue();
  if (!queue.length) return;

  if (state.shuffleMode && queue.length > 1) {
    const curTr = state.currentAlbum?.tracks[state.currentTrackIndex];
    let pick = queue[Math.floor(Math.random() * queue.length)];
    for (let tries = 0; tries < 6 && curTr && pick.track.id === curTr.id; tries++) {
      pick = queue[Math.floor(Math.random() * queue.length)];
    }
    loadAlbumIntoPlayer(pick.album, pick.trackIdx, true);
    return;
  }

  const alb = state.currentAlbum;
  if (!alb) {
    loadAlbumIntoPlayer(queue[0].album, 0, true);
    return;
  }

  if (state.currentTrackIndex + 1 < alb.tracks.length) {
    loadTrack(state.currentTrackIndex + 1, true);
    return;
  }

  if (state.continuousPlay) {
    const sourceAlbums = state.filteredAlbums.length ? state.filteredAlbums : state.albums;
    const albIdx = sourceAlbums.findIndex((a) => a.id === alb.id);
    const nextAlb = sourceAlbums[(albIdx + 1 + sourceAlbums.length) % sourceAlbums.length];
    if (nextAlb) {
      loadAlbumIntoPlayer(nextAlb, 0, true);
      showToast(`Siguiente disco: ${nextAlb.artist} — ${nextAlb.album}`);
      return;
    }
  }
  setPlayingState(false);
}

function playPrevTrack() {
  const alb = state.currentAlbum;
  if (!alb) return;
  if (state.currentTrackIndex > 0) {
    loadTrack(state.currentTrackIndex - 1, true);
    return;
  }
  if (state.continuousPlay) {
    const sourceAlbums = state.filteredAlbums.length ? state.filteredAlbums : state.albums;
    const albIdx = sourceAlbums.findIndex((a) => a.id === alb.id);
    const prevAlb = sourceAlbums[(albIdx - 1 + sourceAlbums.length) % sourceAlbums.length];
    if (prevAlb) {
      loadAlbumIntoPlayer(prevAlb, Math.max(0, prevAlb.tracks.length - 1), true);
      return;
    }
  }
  loadTrack(0, true);
}

function playAllLibrary(shuffle = false) {
  const queue = getFlatLibraryQueue();
  if (!queue.length) {
    showToast("Tu biblioteca está vacía.");
    return;
  }
  state.continuousPlay = true;
  state.shuffleMode = shuffle;
  $("continuousBtn").classList.toggle("active-toggle", state.continuousPlay);
  $("shuffleBtn").classList.toggle("active-toggle", state.shuffleMode);

  const first = shuffle ? queue[Math.floor(Math.random() * queue.length)] : queue[0];
  loadAlbumIntoPlayer(first.album, first.trackIdx, true);
  showToast(shuffle ? "Reproduciendo toda tu música en modo aleatorio" : "Reproduciendo toda tu música de corrido");
}

function renderAllMusicList() {
  const listEl = $("allmusicList");
  if (!listEl) return;
  const queue = getFlatLibraryQueue();
  $("allmusicCount").textContent = `${queue.length} ${queue.length === 1 ? "canción" : "canciones"} en total`;
  listEl.innerHTML = "";
  const curTr = state.currentAlbum?.tracks[state.currentTrackIndex];

  queue.forEach((entry, i) => {
    const isActive = curTr && curTr.id === entry.track.id;
    const row = document.createElement("div");
    row.className = `track-row ${isActive ? "active" : ""}`;
    row.innerHTML = `
      <div class="track-row-left">
        <span class="track-num">${i + 1}.</span>
        <img class="allmusic-row-thumb" src="${entry.album.resolved_cover || DEFAULT_COVER}" alt="" />
        <div class="allmusic-row-meta">
          <span class="track-name">${escapeHtml(entry.track.title)}</span>
          <span class="allmusic-row-sub">${escapeHtml(entry.album.artist)} — ${escapeHtml(entry.album.album)}</span>
        </div>
      </div>
      <div class="track-row-right">
        ${entry.track.mp3_drive_id ? `<span class="mini-tag mp3">MP3</span>` : ""}
        ${entry.track.video_drive_id ? `<span class="mini-tag mp4">MP4</span>` : ""}
        <span class="track-dur">${fmtTime(entry.track.duration)}</span>
      </div>
    `;
    row.onclick = () => loadAlbumIntoPlayer(entry.album, entry.trackIdx, true);
    listEl.appendChild(row);
  });
}

function setRightTab(tab) {
  state.rightTab = tab;
  document.querySelectorAll(".sleeve-tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });

  const audio = $("audioPlayer");
  const video = $("videoPlayer");
  const tr = state.currentAlbum?.tracks[state.currentTrackIndex];

  $("sleeveStage").classList.toggle("hidden", tab === "video" || tab === "allmusic");
  $("allmusicStage").classList.toggle("hidden", tab !== "allmusic");
  $("videoStage").classList.toggle("hidden", tab !== "video");

  if (tab === "allmusic") {
    renderAllMusicList();
  }

  if (tab === "video") {
    if (tr?.video_drive_id && video.src) {
      const wasPlaying = !audio.paused;
      const t = audio.currentTime || 0;
      audio.pause();
      if (Math.abs(video.currentTime - t) > 1) {
        try { video.currentTime = t; } catch {}
      }
      if (wasPlaying) {
        video.play().catch(() => {});
        setPlayingState(true);
      }
    }
  } else {
    if (tab === "sleeve" || tab === "tracklist") {
      $("sleeve3dCard").classList.toggle("flipped", tab === "tracklist");
    }

    if (!video.paused) {
      const t = video.currentTime || 0;
      video.pause();
      if (audio.src) {
        try { audio.currentTime = t; } catch {}
        ensureAudioAnalyser();
        audio.play().catch(() => {});
        setPlayingState(true);
      }
    }
  }
}

// =========================================================
// CLIENT-SIDE ITUNES COVER SEARCH (Works 100% on GitHub Pages!)
// =========================================================
async function searchCoversClient(query) {
  const cleaned = (query || "").trim();
  if (!cleaned) return [];
  const results = [];
  const seen = new Set();

  for (const entity of ["album", "song"]) {
    try {
      const url = `https://itunes.apple.com/search?term=${encodeURIComponent(cleaned)}&media=music&entity=${entity}&limit=10`;
      const res = await fetch(url);
      if (!res.ok) continue;
      const data = await res.json();
      for (const item of data.results || []) {
        const art = item.artworkUrl100 || item.artworkUrl60;
        if (!art) continue;
        const hdArt = art.replace(/\d+x\d+bb/, "600x600bb");
        const album = item.collectionName || item.trackName || "";
        const artist = item.artistName || "";
        const k = `${artist.toLowerCase()}::${album.toLowerCase()}`;
        if (seen.has(k)) continue;
        seen.add(k);
        results.push({
          cover_url: hdArt,
          album,
          artist,
          genre: item.primaryGenreName || "Pop",
          year: (item.releaseDate || "").slice(0, 4),
        });
      }
    } catch {}
    if (results.length >= 12) break;
  }
  return results.slice(0, 12);
}

// =========================================================
// MODAL: ADD MUSIC (YOUTUBE -> DRIVE & DIRECT UPLOAD -> DRIVE)
// =========================================================
function openDownloadModal() {
  if (!window.driveStorage.isSignedIn()) {
    showToast("Inicia sesión con tu correo de Google primero para guardar en tu Google Drive.");
    handleGoogleLogin();
    return;
  }
  updateBackendHints();
  $("downloadModal").classList.remove("hidden");
  if (state.modalMode === "youtube") $("ytSearchInput").focus();
  refreshTasks();
}

function closeDownloadModal() {
  $("downloadModal").classList.add("hidden");
}

function setModalMode(mode) {
  state.modalMode = mode;
  document.querySelectorAll(".mode-tab").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  $("youtubeModePanel").classList.toggle("hidden", mode !== "youtube");
  $("uploadModePanel").classList.toggle("hidden", mode !== "upload");
}

async function searchYouTubePublicFallback(q) {
  // Public Piped API instances (CORS-enabled) so YouTube search works even without a custom backend!
  const pipedInstances = [
    "https://pipedapi.kavin.rocks",
    "https://pipedapi.adminforge.de",
    "https://api.piped.private.coffee",
  ];
  for (const host of pipedInstances) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5500);
      const res = await fetch(`${host}/search?q=${encodeURIComponent(q)}&filter=videos`, {
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const data = await res.json();
      const items = (data.items || []).filter((it) => it.url && it.url.includes("watch?v="));
      if (!items.length) continue;
      return items.map((it) => {
        const vidId = (it.url.split("v=")[1] || "").split("&")[0];
        const rawTitle = it.title || "Sin título";
        const channel = it.uploaderName || "";
        const parts = rawTitle.includes(" - ") ? rawTitle.split(" - ", 2) : [channel.replace(/\s*-\s*Topic$/i, ""), rawTitle];
        return {
          id: vidId,
          url: `https://www.youtube.com/watch?v=${vidId}`,
          raw_title: rawTitle,
          title: (parts[1] || rawTitle).trim(),
          artist: (parts[0] || channel || "Artista").trim(),
          channel,
          duration: Number(it.duration || 0),
          thumbnail: it.thumbnail || `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg`,
        };
      });
    } catch {}
  }
  return [];
}

let _cachedBackendUrl = null;
let _lastBackendProbe = 0;

async function resolveActiveBackend() {
  if (_cachedBackendUrl !== null && Date.now() - _lastBackendProbe < 15000) {
    return _cachedBackendUrl;
  }
  _lastBackendProbe = Date.now();
  // Prefer local residential server if running on the user's PC (avoids datacenter IP limits)
  if (location.hostname === "127.0.0.1" || location.hostname === "localhost" || window.innerWidth > 768) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 900);
      const r = await fetch("http://127.0.0.1:8765/api/tasks", { signal: controller.signal });
      clearTimeout(timer);
      if (r.ok) {
        _cachedBackendUrl = "http://127.0.0.1:8765";
        return _cachedBackendUrl;
      }
    } catch {}
  }
  const configured = getBackendUrl();
  if (configured) {
    _cachedBackendUrl = configured;
    return configured;
  }
  _cachedBackendUrl = "";
  return "";
}

async function searchYouTube(limit = 30) {
  const q = $("ytSearchInput").value.trim();
  if (!q) return;
  state.ytSearchLimit = limit;
  const listEl = $("ytResultsList");
  listEl.innerHTML = `<div class="placeholder-msg">Buscando videos en YouTube...</div>`;
  $("ytLoadMoreBtn").classList.add("hidden");

  try {
    let items = [];
    const backend = await resolveActiveBackend();
    if (backend) {
      try {
        const res = await fetch(`${backend}/api/search/youtube?q=${encodeURIComponent(q)}&limit=${limit}`);
        if (res.ok) {
          const data = await res.json();
          items = data.results || [];
        }
      } catch {}
    }

    if (!items.length) {
      items = await searchYouTubePublicFallback(q);
    }

    $("ytResultsTitle").textContent = `Resultados de YouTube (${items.length})`;
    if (!items.length) {
      listEl.innerHTML = `<div class="placeholder-msg">No se encontraron videos en este momento. Intenta con otro nombre o sube tu MP3/MP4 en la otra pestaña.</div>`;
      return;
    }

    listEl.innerHTML = "";
    items.forEach((item) => {
      const div = document.createElement("div");
      div.className = "yt-result-item";
      div.innerHTML = `
        <img class="yt-thumb" src="${item.thumbnail}" alt="" />
        <div class="yt-res-info">
          <div class="yt-res-title">${escapeHtml(item.raw_title)}</div>
          <div class="yt-res-meta">${escapeHtml(item.channel)} · ${fmtTime(item.duration)}</div>
        </div>
      `;
      div.onclick = () => selectYtItem(item, div);
      listEl.appendChild(div);
    });

    if (backend && !/^https?:\/\//i.test(q) && limit < 60 && items.length >= 20) {
      $("ytLoadMoreBtn").classList.remove("hidden");
    }

    if (/^https?:\/\//i.test(q) && items.length === 1) {
      selectYtItem(items[0], listEl.firstElementChild);
    }
  } catch (err) {
    listEl.innerHTML = `<div class="placeholder-msg">No se pudo completar la búsqueda. Intenta de nuevo.</div>`;
  }
}

async function selectYtItem(item, rowEl) {
  state.selectedYtItem = item;
  document.querySelectorAll(".yt-result-item").forEach((el) => el.classList.remove("selected"));
  if (rowEl) rowEl.classList.add("selected");

  $("configEmpty").classList.add("hidden");
  $("configForm").classList.remove("hidden");

  // On mobile, smoothly scroll directly to the download options & cover picker
  if (window.innerWidth <= 768) {
    setTimeout(() => {
      $("ytConfigCol").scrollIntoView({ behavior: "smooth", block: "start" });
    }, 80);
  }

  $("cfgTitle").value = item.title || "";
  $("cfgArtist").value = item.artist || "";
  $("cfgAlbum").value = item.title || "";
  $("cfgGenre").value = "";
  $("cfgYear").value = "";
  state.selectedCoverUrl = item.thumbnail;
  $("cfgCoverImg").src = item.thumbnail;
  $("cfgCoverSearchInput").value = `${item.artist} ${item.title}`.trim();

  await fetchCoversIntoGrid($("cfgCoverGrid"), `${item.artist} ${item.title}`.trim(), true, (opt) => {
    state.selectedCoverUrl = opt.cover_url;
    $("cfgCoverImg").src = opt.cover_url;
    if (!opt.isYt) {
      if (opt.album) $("cfgAlbum").value = opt.album;
      if (opt.genre) $("cfgGenre").value = opt.genre;
      if (opt.year) $("cfgYear").value = opt.year;
    }
  }, item.thumbnail);
}

async function fetchCoversIntoGrid(gridEl, query, autoPickFirst, onSelect, fallbackThumb = "") {
  gridEl.innerHTML = `<div class="placeholder-msg small" style="grid-column: 1 / -1;">Buscando carátulas HD...</div>`;
  const covers = await searchCoversClient(query);
  gridEl.innerHTML = "";

  const allOptions = [...covers];
  if (fallbackThumb) {
    allOptions.push({ cover_url: fallbackThumb, album: "", artist: "", genre: "", year: "", isYt: true });
  }
  if (!allOptions.length) {
    gridEl.innerHTML = `<div class="placeholder-msg small" style="grid-column: 1 / -1;">No se encontraron carátulas.</div>`;
    return;
  }

  let currentChosen = "";
  if (autoPickFirst && covers.length > 0) {
    currentChosen = covers[0].cover_url;
    onSelect(covers[0]);
  }

  allOptions.forEach((opt) => {
    const el = document.createElement("div");
    el.className = `cover-option ${opt.cover_url === currentChosen ? "selected" : ""}`;
    el.title = opt.isYt ? "Miniatura de YouTube" : `${opt.artist} — ${opt.album} (${opt.year || ""})`;
    el.innerHTML = `<img src="${opt.cover_url}" alt="" loading="lazy" />`;
    el.onclick = () => {
      onSelect(opt);
      gridEl.querySelectorAll(".cover-option").forEach((c) => c.classList.remove("selected"));
      el.classList.add("selected");
    };
    gridEl.appendChild(el);
  });
}

async function startYoutubeDownloadToDrive() {
  const backend = await resolveActiveBackend();
  if (!backend) {
    showToast("El servicio de descarga MP3/MP4 está desconectado. Abre Iniciar_VinylVault.bat en tu PC o usa 'Subir MP3 / MP4'.");
    return;
  }
  if (!window.driveStorage.isSignedIn()) {
    showToast("Inicia sesión con Google para guardar en tu Google Drive.");
    return;
  }
  if (!state.selectedYtItem) return;

  const downloadMp3 = $("cfgMp3").checked;
  const downloadVideo = $("cfgVideo").checked;
  if (!downloadMp3 && !downloadVideo) {
    showToast("Marca al menos MP3 o Video MP4");
    return;
  }

  const payload = {
    url: state.selectedYtItem.url,
    title: $("cfgTitle").value.trim(),
    artist: $("cfgArtist").value.trim(),
    album: $("cfgAlbum").value.trim(),
    genre: $("cfgGenre").value.trim(),
    year: $("cfgYear").value.trim(),
    cover_url: state.selectedCoverUrl,
    download_mp3: downloadMp3,
    download_video: downloadVideo,
    google_access_token: window.driveStorage.accessToken,
    drive_folders: window.driveStorage.folders,
    client_id: window.driveStorage.user?.email || "",
  };

  try {
    const res = await fetch(`${backend}/api/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error("No se pudo iniciar la descarga");
    showToast(`Descargando "${payload.title || "canción"}" directo a tu Google Drive...`);
    refreshTasks();
  } catch (err) {
    showToast(`Error: ${err.message}`);
  }
}

// DIRECT UPLOAD FROM DEVICE TO USER'S GOOGLE DRIVE (100% STATIC / GITHUB PAGES)
async function startDirectUploadToDrive() {
  if (!window.driveStorage.isSignedIn()) {
    showToast("Inicia sesión con Google primero.");
    return;
  }
  const mp3File = $("upMp3File").files[0] || null;
  const videoFile = $("upVideoFile").files[0] || null;
  if (!mp3File && !videoFile) {
    showToast("Selecciona al menos un archivo MP3 o MP4.");
    return;
  }

  const rawName = (mp3File || videoFile).name.replace(/\.[^.]+$/, "");
  const title = $("upTitle").value.trim() || rawName;
  const artist = $("upArtist").value.trim() || "Artista Desconocido";
  const album = $("upAlbum").value.trim() || title;
  const genre = $("upGenre").value.trim() || "General";
  const year = $("upYear").value.trim();

  const taskId = "up_" + Date.now();
  const task = { id: taskId, title, status: "downloading", progress: 10, message: "Subiendo a Google Drive..." };
  state.localTasks.unshift(task);
  renderQueueUI([]);

  try {
    let mp3DriveId = null;
    let videoDriveId = null;
    let coverDriveId = null;

    if (state.uploadCoverUrl) {
      task.progress = 20;
      task.message = "Guardando carátula HD en Google Drive...";
      renderQueueUI([]);
      coverDriveId = await window.driveStorage.uploadCoverFromUrl(
        state.uploadCoverUrl,
        `${artist}_${album}_${Date.now()}`.replace(/[^\w\-]+/g, "_")
      );
    }

    if (mp3File) {
      task.progress = 45;
      task.message = `Subiendo MP3 (${mp3File.name}) a tu Drive...`;
      renderQueueUI([]);
      const up = await window.driveStorage.uploadBlob(
        mp3File.name,
        mp3File,
        mp3File.type || "audio/mpeg",
        window.driveStorage.folders.mp3
      );
      mp3DriveId = up.id;
    }

    if (videoFile) {
      task.progress = 75;
      task.message = `Subiendo Video MP4 (${videoFile.name}) a tu Drive...`;
      renderQueueUI([]);
      const up = await window.driveStorage.uploadBlob(
        videoFile.name,
        videoFile,
        videoFile.type || "video/mp4",
        window.driveStorage.folders.videos
      );
      videoDriveId = up.id;
    }

    const newTrack = {
      id: "tr_" + Math.random().toString(36).slice(2, 11),
      youtube_id: null,
      youtube_url: null,
      title,
      artist,
      album,
      genre,
      year,
      duration: 0,
      mp3_drive_id: mp3DriveId,
      video_drive_id: videoDriveId,
      cover_drive_id: coverDriveId,
      cover_url: state.uploadCoverUrl || null,
      spine_color: pickSpineColor(`${artist.toLowerCase()}::${album.toLowerCase()}`),
      added_at: new Date().toISOString(),
    };

    state.tracks.push(newTrack);
    await persistTracksToDrive();

    task.progress = 100;
    task.status = "done";
    task.message = "¡Subido y guardado en tu Google Drive!";
    renderQueueUI([]);
    showToast(`¡"${title}" guardado en tu Google Drive!`);
    $("upMp3File").value = "";
    $("upVideoFile").value = "";
  } catch (err) {
    task.status = "error";
    task.message = `Error: ${err.message}`;
    renderQueueUI([]);
    showToast(`Error subiendo a Drive: ${err.message}`);
  }
}

async function refreshTasks() {
  const backend = await resolveActiveBackend();
  let remoteTasks = [];
  if (backend) {
    try {
      const cid = window.driveStorage.user?.email ? `?client_id=${encodeURIComponent(window.driveStorage.user.email)}` : "";
      const res = await fetch(`${backend}/api/tasks${cid}`);
      const data = await res.json();
      remoteTasks = data.tasks || [];
    } catch {}
  }

  let addedNewDriveTrack = false;
  for (const t of remoteTasks) {
    if (t.status === "done" && !state.lastDoneTasks.has(t.id)) {
      if (t.track && window.driveStorage.isSignedIn()) {
        state.lastDoneTasks.add(t.id);
        const idx = state.tracks.findIndex(
          (x) =>
            (t.track.mp3_drive_id && x.mp3_drive_id === t.track.mp3_drive_id) ||
            (t.track.youtube_id && x.youtube_id === t.track.youtube_id) ||
            x.id === t.track.id
        );
        if (idx >= 0) {
          state.tracks[idx] = { ...state.tracks[idx], ...t.track };
        } else {
          state.tracks.push(t.track);
          addedNewDriveTrack = true;
        }
        if (addedNewDriveTrack) showToast(t.message);
      } else if (!t.track) {
        state.lastDoneTasks.add(t.id);
      }
    }
  }

  if (addedNewDriveTrack) {
    await persistTracksToDrive();
  }

  renderQueueUI(remoteTasks);
}

function renderQueueUI(remoteTasks) {
  const all = [...state.localTasks, ...remoteTasks].slice(0, 8);
  const activeCount = all.filter((t) => t.status === "queued" || t.status === "downloading").length;
  const badge = $("activeTasksBadge");
  badge.textContent = activeCount;
  badge.classList.toggle("hidden", activeCount === 0);

  const qList = $("queueList");
  if (!all.length) {
    qList.innerHTML = `<div class="placeholder-msg small">No hay descargas recientes.</div>`;
    return;
  }
  qList.innerHTML = all
    .map(
      (t) => `
    <div class="queue-item">
      <div class="queue-top">
        <strong>${escapeHtml(t.title)}</strong>
        <span>${escapeHtml(t.message)} (${t.progress}%)</span>
      </div>
      <div class="queue-bar">
        <div class="queue-bar-fill" style="width:${t.progress}%; ${t.status === "error" ? "background:#ef4444;" : ""}"></div>
      </div>
    </div>`
    )
    .join("");
}

// =========================================================
// EDIT ALBUM & COVER ART MODAL (SAVES DIRECTLY TO GOOGLE DRIVE)
// =========================================================
async function openCoverModal(album) {
  if (!album) return;
  state.editAlbumTarget = album;
  state.editCoverUrl = "";
  $("editCoverPreview").src = album.resolved_cover || DEFAULT_COVER;
  $("editAlbumName").value = album.album;
  $("editArtistName").value = album.artist;
  $("editGenreName").value = album.genre || "";
  $("editYearName").value = album.year || "";
  $("editCoverSearchInput").value = `${album.artist} ${album.album}`.trim();
  $("coverModal").classList.remove("hidden");

  await fetchCoversIntoGrid($("editCoverGrid"), `${album.artist} ${album.album}`.trim(), false, (opt) => {
    state.editCoverUrl = opt.cover_url;
    $("editCoverPreview").src = opt.cover_url;
  });
}

async function saveAlbumEdits() {
  const alb = state.editAlbumTarget;
  if (!alb) return;
  const newAlbum = $("editAlbumName").value.trim() || alb.album;
  const newArtist = $("editArtistName").value.trim() || alb.artist;
  const newGenre = $("editGenreName").value.trim() || alb.genre;
  const newYear = $("editYearName").value.trim();

  let newCoverDriveId = null;
  if (state.editCoverUrl && window.driveStorage.isSignedIn()) {
    showToast("Guardando nueva carátula en tu Google Drive...");
    newCoverDriveId = await window.driveStorage.uploadCoverFromUrl(
      state.editCoverUrl,
      `cover_${Date.now()}`
    );
  }

  for (const t of state.tracks) {
    const matchArtist = (t.artist || "").trim().toLowerCase() === alb.artist.trim().toLowerCase();
    const matchAlbum = (t.album || t.title || "").trim().toLowerCase() === alb.album.trim().toLowerCase();
    if (matchArtist && matchAlbum) {
      t.album = newAlbum;
      t.artist = newArtist;
      t.genre = newGenre;
      if (newYear) t.year = newYear;
      if (newCoverDriveId) t.cover_drive_id = newCoverDriveId;
      if (state.editCoverUrl) t.cover_url = state.editCoverUrl;
    }
  }

  await persistTracksToDrive();
  $("coverModal").classList.add("hidden");
  showToast("¡Vinilo y carátula actualizados en tu Google Drive!");
}

// =========================================================
// SETTINGS MODAL
// =========================================================
function openSettingsModal() {
  $("settingsGoogleClientId").value = window.driveStorage.getClientId();
  $("settingsBackendUrl").value = getBackendUrl();
  $("settingsModal").classList.remove("hidden");
}

function saveSettings() {
  window.driveStorage.setClientId($("settingsGoogleClientId").value.trim());
  localStorage.setItem("vv_backend_url", $("settingsBackendUrl").value.trim());
  updateBackendHints();
  $("settingsModal").classList.add("hidden");
  showToast("Configuración guardada.");
}

// =========================================================
// EVENT WIRING
// =========================================================
function bindEvents() {
  $("brandBtn").onclick = () => switchView("shelf");
  document.querySelectorAll(".view-btn").forEach((b) => {
    b.onclick = () => switchView(b.dataset.view);
  });

  $("googleAuthBtn").onclick = handleGoogleLogin;
  $("gateGoogleBtn").onclick = handleGoogleLogin;
  $("logoutBtn").onclick = handleGoogleLogout;

  $("closeDriveConsentBtn").onclick = () => $("driveConsentModal").classList.add("hidden");
  $("cancelDriveConsentBtn").onclick = () => $("driveConsentModal").classList.add("hidden");
  $("confirmDriveConsentBtn").onclick = proceedToGoogleRedirect;

  if ($("openThemeBtn")) $("openThemeBtn").onclick = () => $("themeModal").classList.remove("hidden");
  if ($("closeThemeBtn")) $("closeThemeBtn").onclick = () => $("themeModal").classList.add("hidden");
  document.querySelectorAll(".theme-card").forEach((card) => {
    card.onclick = () => {
      applyTheme(card.dataset.theme);
      showToast(`Tema aplicado: ${card.querySelector("strong").textContent}`);
      $("themeModal").classList.add("hidden");
    };
  });

  if ($("openSettingsBtn")) $("openSettingsBtn").onclick = openSettingsModal;
  if ($("gateSettingsBtn")) $("gateSettingsBtn").onclick = openSettingsModal;
  if ($("bannerOpenSettingsBtn")) $("bannerOpenSettingsBtn").onclick = openSettingsModal;
  if ($("closeSettingsBtn")) $("closeSettingsBtn").onclick = () => $("settingsModal").classList.add("hidden");
  if ($("cancelSettingsBtn")) $("cancelSettingsBtn").onclick = () => $("settingsModal").classList.add("hidden");
  if ($("saveSettingsBtn")) $("saveSettingsBtn").onclick = saveSettings;

  // Mobile bottom nav
  document.querySelectorAll(".mob-nav-btn[data-view]").forEach((b) => {
    b.onclick = () => switchView(b.dataset.view);
  });
  if ($("mobAddBtn")) $("mobAddBtn").onclick = openDownloadModal;
  if ($("mobThemeBtn")) $("mobThemeBtn").onclick = () => $("themeModal").classList.remove("hidden");

  // Touch swipe on Shelf & Crate (Mobile friendly)
  let touchStartX = 0;
  let touchStartY = 0;
  $("shelfViewport").addEventListener("touchstart", (e) => {
    touchStartX = e.touches[0].clientX;
  }, { passive: true });
  $("shelfViewport").addEventListener("touchend", (e) => {
    const dx = e.changedTouches[0].clientX - touchStartX;
    if (Math.abs(dx) > 36) moveShelf(dx < 0 ? 1 : -1);
  }, { passive: true });

  $("crateBox").addEventListener("touchstart", (e) => {
    touchStartY = e.touches[0].clientY;
  }, { passive: true });
  $("crateBox").addEventListener("touchend", (e) => {
    const dy = e.changedTouches[0].clientY - touchStartY;
    if (Math.abs(dy) > 34) moveShelf(dy < 0 ? 1 : -1);
  }, { passive: true });

  $("openDownloadBtn").onclick = openDownloadModal;
  $("emptyDownloadBtn").onclick = openDownloadModal;
  $("closeDownloadBtn").onclick = closeDownloadModal;

  document.querySelectorAll(".mode-tab").forEach((b) => {
    b.onclick = () => setModalMode(b.dataset.mode);
  });

  // Auto-fill upload title & search covers when picking local MP3/MP4
  const onFilePick = () => {
    const f = $("upMp3File").files[0] || $("upVideoFile").files[0];
    if (!f) return;
    const stem = f.name.replace(/\.[^.]+$/, "");
    if (!$("upTitle").value) {
      if (stem.includes(" - ")) {
        const [a, t] = stem.split(" - ", 2);
        $("upArtist").value = a.trim();
        $("upTitle").value = t.trim();
        $("upAlbum").value = t.trim();
      } else {
        $("upTitle").value = stem;
        $("upAlbum").value = stem;
      }
    }
    const q = `${$("upArtist").value} ${$("upTitle").value}`.trim();
    $("upCoverSearchInput").value = q;
    fetchCoversIntoGrid($("upCoverGrid"), q, true, (opt) => {
      state.uploadCoverUrl = opt.cover_url;
      $("upCoverImg").src = opt.cover_url;
      if (opt.album) $("upAlbum").value = opt.album;
      if (opt.genre) $("upGenre").value = opt.genre;
      if (opt.year) $("upYear").value = opt.year;
    });
  };
  $("upMp3File").onchange = onFilePick;
  $("upVideoFile").onchange = onFilePick;
  $("upCoverSearchBtn").onclick = () =>
    fetchCoversIntoGrid($("upCoverGrid"), $("upCoverSearchInput").value.trim(), false, (opt) => {
      state.uploadCoverUrl = opt.cover_url;
      $("upCoverImg").src = opt.cover_url;
    });
  $("startUploadDriveBtn").onclick = startDirectUploadToDrive;

  // Shelf
  $("shelfPrevBtn").onclick = () => moveShelf(-1);
  $("shelfNextBtn").onclick = () => moveShelf(1);
  $("shelfViewport").addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaY) > 10 || Math.abs(e.deltaX) > 10) {
      moveShelf((e.deltaY || e.deltaX) > 0 ? 1 : -1);
    }
  });
  $("shelfPlayAllBtn").onclick = () => playAllLibrary(false);
  $("shelfPlayBtn").onclick = () => {
    const alb = state.filteredAlbums[state.selectedIndex];
    if (alb) loadAlbumIntoPlayer(alb, 0, true);
  };
  $("shelfInspectBtn").onclick = () => {
    const alb = state.filteredAlbums[state.selectedIndex];
    if (alb) openInspectModal(alb);
  };
  $("shelfCoverBtn").onclick = () => {
    const alb = state.filteredAlbums[state.selectedIndex];
    if (alb) openCoverModal(alb);
  };

  // Crate
  $("cratePrevBtn").onclick = () => moveShelf(-1);
  $("crateNextBtn").onclick = () => moveShelf(1);
  $("crateBox").addEventListener("wheel", (e) => {
    e.preventDefault();
    moveShelf(e.deltaY > 0 ? 1 : -1);
  });
  $("cratePlayBtn").onclick = () => {
    const alb = state.filteredAlbums[state.selectedIndex];
    if (alb) loadAlbumIntoPlayer(alb, 0, true);
  };
  $("crateInspectBtn").onclick = () => {
    const alb = state.filteredAlbums[state.selectedIndex];
    if (alb) openInspectModal(alb);
  };

  // Inspect
  $("closeInspectBtn").onclick = closeInspectModal;
  $("inspectCard").onclick = () => $("inspectCard").classList.toggle("flipped");
  $("inspectFlipBtn").onclick = () => $("inspectCard").classList.toggle("flipped");
  $("inspectPlayBtn").onclick = () => {
    if (inspectAlbumRef) {
      closeInspectModal();
      loadAlbumIntoPlayer(inspectAlbumRef, 0, true);
    }
  };
  $("inspectCoverBtn").onclick = () => {
    if (inspectAlbumRef) {
      closeInspectModal();
      openCoverModal(inspectAlbumRef);
    }
  };

  // Player
  $("playPauseBtn").onclick = togglePlayPause;
  $("prevTrackBtn").onclick = playPrevTrack;
  $("nextTrackBtn").onclick = playNextTrack;
  $("continuousBtn").onclick = () => {
    state.continuousPlay = !state.continuousPlay;
    $("continuousBtn").classList.toggle("active-toggle", state.continuousPlay);
    showToast(state.continuousPlay ? "Reproducción continua (todos los discos) activada" : "Reproducción solo disco actual");
  };
  $("shuffleBtn").onclick = () => {
    state.shuffleMode = !state.shuffleMode;
    $("shuffleBtn").classList.toggle("active-toggle", state.shuffleMode);
    showToast(state.shuffleMode ? "Modo aleatorio activado" : "Modo aleatorio desactivado");
  };
  $("allmusicPlayAllBtn").onclick = () => playAllLibrary(false);
  $("allmusicShuffleBtn").onclick = () => playAllLibrary(true);
  $("volumeSlider").oninput = (e) => {
    const v = parseFloat(e.target.value);
    $("audioPlayer").volume = v;
    $("videoPlayer").volume = v;
  };
  document.querySelectorAll(".sleeve-tab").forEach((b) => {
    b.onclick = () => setRightTab(b.dataset.tab);
  });
  $("sleeveFront").onclick = () => setRightTab("tracklist");
  $("flipToFrontBtn").onclick = () => setRightTab("sleeve");
  $("playerEditCoverBtn").onclick = () => openCoverModal(state.currentAlbum);

  $("downloadMissingVideoBtn").onclick = async () => {
    const backend = getBackendUrl();
    const tr = state.currentAlbum?.tracks[state.currentTrackIndex];
    if (!backend) {
      showToast("Configura el servidor de YouTube en ⚙ Configuración para bajar videos.");
      return;
    }
    if (!tr?.youtube_url) {
      showToast("Esta pista no tiene enlace de YouTube asociado.");
      return;
    }
    await fetch(`${backend}/api/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: tr.youtube_url,
        title: tr.title,
        artist: tr.artist,
        album: tr.album,
        genre: tr.genre,
        year: tr.year,
        download_mp3: false,
        download_video: true,
        google_access_token: window.driveStorage.accessToken,
        drive_folders: window.driveStorage.folders,
        client_id: window.driveStorage.user?.email || "",
      }),
    });
    showToast(`Descargando video MP4 de "${tr.title}" a tu Google Drive...`);
    refreshTasks();
  };

  const audio = $("audioPlayer");
  const video = $("videoPlayer");
  audio.addEventListener("timeupdate", () => {
    if (state.rightTab === "video") return;
    $("currentTime").textContent = fmtTime(audio.currentTime);
    $("totalTime").textContent = fmtTime(audio.duration);
    updateTonearmAngle();
  });
  audio.addEventListener("ended", () => {
    playNextTrack();
  });
  video.addEventListener("ended", () => {
    if (state.rightTab === "video") playNextTrack();
  });
  video.addEventListener("play", () => setPlayingState(true));
  video.addEventListener("pause", () => {
    if (state.rightTab === "video") setPlayingState(false);
  });
  video.addEventListener("timeupdate", () => {
    if (state.rightTab !== "video") return;
    $("currentTime").textContent = fmtTime(video.currentTime);
    $("totalTime").textContent = fmtTime(video.duration);
    updateTonearmAngle();
  });

  // YouTube modal
  $("ytSearchBtn").onclick = () => searchYouTube(30);
  $("ytLoadMoreBtn").onclick = () => searchYouTube(60);
  $("ytSearchInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") searchYouTube(30);
  });
  $("cfgCoverSearchBtn").onclick = () =>
    fetchCoversIntoGrid($("cfgCoverGrid"), $("cfgCoverSearchInput").value.trim(), false, (opt) => {
      state.selectedCoverUrl = opt.cover_url;
      $("cfgCoverImg").src = opt.cover_url;
    });
  $("startDownloadBtn").onclick = startYoutubeDownloadToDrive;

  // Edit cover modal
  $("closeCoverModalBtn").onclick = () => $("coverModal").classList.add("hidden");
  $("cancelEditCoverBtn").onclick = () => $("coverModal").classList.add("hidden");
  $("editCoverSearchBtn").onclick = () =>
    fetchCoversIntoGrid($("editCoverGrid"), $("editCoverSearchInput").value.trim(), false, (opt) => {
      state.editCoverUrl = opt.cover_url;
      $("editCoverPreview").src = opt.cover_url;
    });
  $("saveEditCoverBtn").onclick = saveAlbumEdits;

  // Keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
    if (e.key === "Escape") {
      closeDownloadModal();
      closeInspectModal();
      $("coverModal").classList.add("hidden");
      $("settingsModal").classList.add("hidden");
      if ($("themeModal")) $("themeModal").classList.add("hidden");
      if ($("driveConsentModal")) $("driveConsentModal").classList.add("hidden");
      return;
    }
    if (!$("inspectModal").classList.contains("hidden")) {
      if (e.key === " ") {
        e.preventDefault();
        $("inspectCard").classList.toggle("flipped");
      }
      return;
    }
    if (state.activeView === "shelf" || state.activeView === "crate") {
      if (e.key === "ArrowLeft" || e.key === "ArrowUp") moveShelf(-1);
      if (e.key === "ArrowRight" || e.key === "ArrowDown") moveShelf(1);
      if (e.key === "Enter") {
        const alb = state.filteredAlbums[state.selectedIndex];
        if (alb) openInspectModal(alb);
      }
    } else if (state.activeView === "player") {
      if (e.key === " ") {
        e.preventDefault();
        togglePlayPause();
      }
    }
  });
}

// =========================================================
// PWA INSTALL PROMPT (Android / Desktop Chrome / iOS Safari)
// =========================================================
let deferredInstallPrompt = null;

function setupPwaInstall() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  const installBtns = [ $("installAppBtn"), $("gateInstallBtn") ].filter(Boolean);
  const isNativeApk = Boolean(window.TocaDiscoAndroid);
  const isStandalone = isNativeApk || window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone;

  if (isNativeApk && $("topApkBtn")) {
    $("topApkBtn").classList.add("hidden");
  }

  // Always show the Install App button when not already running as an installed app
  if (!isStandalone) {
    installBtns.forEach((b) => b.classList.remove("hidden"));
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    installBtns.forEach((b) => b.classList.remove("hidden"));
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    installBtns.forEach((b) => b.classList.add("hidden"));
    showToast("¡VinylVault instalada en tu teléfono!");
  });

  if ($("closeInstallGuideBtn")) $("closeInstallGuideBtn").onclick = () => $("installGuideModal").classList.add("hidden");
  if ($("okInstallGuideBtn")) $("okInstallGuideBtn").onclick = () => $("installGuideModal").classList.add("hidden");

  installBtns.forEach((btn) => {
    btn.onclick = async () => {
      if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
      } else {
        $("installGuideModal").classList.remove("hidden");
      }
    };
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  initTheme();
  initVuMeterLeds();
  setupInteractiveNeedle();
  bindEvents();
  setupPwaInstall();
  updateBackendHints();
  updateAuthUi();

  // Auto-restore Google session if returning from Google OAuth redirect or active session
  try {
    const user = await window.driveStorage.restoreSessionFromRedirectOrStorage();
    if (user) {
      updateAuthUi();
      showToast(`Bienvenido, ${user.given_name || user.email}`);
      await loadLibraryFromDrive();
      await refreshTasks();
    }
  } catch (err) {
    showToast(`No se pudo completar el inicio de sesión: ${err.message}`);
  }

  requestAnimationFrame(animationLoop);
  setInterval(refreshTasks, 2500);
});
