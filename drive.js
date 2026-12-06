// =========================================================
// Google Identity Services + Google Drive API v3 Client
// Almacena library.json, mp3/, videos/ y covers/ en el Drive del usuario
// =========================================================

class GoogleDriveStorage {
  constructor() {
    this.accessToken = null;
    this.tokenExpiry = 0;
    this.user = null;
    this.tokenClient = null;
    this.folders = {
      root: null,
      mp3: null,
      videos: null,
      covers: null,
    };
    this.libraryFileId = null;
    this.blobCache = new Map();
    this.pendingBlobs = new Map();
  }

  getRedirectUri() {
    return window.location.origin + window.location.pathname;
  }

  async restoreSessionFromRedirectOrStorage() {
    // 1. Check OAuth 2.0 implicit redirect hash (#access_token=...)
    if (window.location.hash && window.location.hash.includes("access_token=")) {
      const params = new URLSearchParams(window.location.hash.slice(1));
      const token = params.get("access_token");
      const expiresIn = Number(params.get("expires_in") || 3500);
      // Clean URL immediately so token isn't visible in address bar
      window.history.replaceState(null, "", this.getRedirectUri());
      if (token) {
        this.accessToken = token;
        this.tokenExpiry = Date.now() + (expiresIn - 60) * 1000;
        localStorage.setItem("vv_access_token", this.accessToken);
        localStorage.setItem("vv_token_expiry", String(this.tokenExpiry));
        await this.fetchUserProfile();
        await this.ensureFolderStructure();
        return this.user;
      }
    }

    // 2. Restore from localStorage if still valid (persists across tabs & PWA reopen)
    const savedToken = localStorage.getItem("vv_access_token") || sessionStorage.getItem("vv_access_token");
    const savedExpiry = Number(localStorage.getItem("vv_token_expiry") || sessionStorage.getItem("vv_token_expiry") || 0);
    if (savedToken && Date.now() < savedExpiry) {
      this.accessToken = savedToken;
      this.tokenExpiry = savedExpiry;
      try {
        await this.fetchUserProfile();
        await this.ensureFolderStructure();
        return this.user;
      } catch {
        this.signOut();
      }
    }

    // 3. Try silent background token refresh if user previously logged in
    const hadSession = localStorage.getItem("vv_user_hint");
    if (hadSession && window.google?.accounts?.oauth2 && this.getClientId()) {
      try {
        await this.signIn(false);
        if (this.accessToken) {
          localStorage.setItem("vv_access_token", this.accessToken);
          localStorage.setItem("vv_token_expiry", String(this.tokenExpiry));
          return this.user;
        }
      } catch {}
    }
    return null;
  }

  redirectToGoogleLogin() {
    const clientId = this.getClientId();
    if (!clientId) {
      throw new Error("NO_CLIENT_ID");
    }
    const scopes = [
      "https://www.googleapis.com/auth/drive.file",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
    ].join(" ");

    const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", this.getRedirectUri());
    authUrl.searchParams.set("response_type", "token");
    authUrl.searchParams.set("scope", scopes);
    authUrl.searchParams.set("include_granted_scopes", "true");
    authUrl.searchParams.set("prompt", "select_account");

    window.location.href = authUrl.toString();
  }

  getClientId() {
    return (
      localStorage.getItem("vv_google_client_id") ||
      (window.VINYLVAULT_CONFIG && window.VINYLVAULT_CONFIG.GOOGLE_CLIENT_ID) ||
      ""
    ).trim();
  }

  setClientId(clientId) {
    localStorage.setItem("vv_google_client_id", (clientId || "").trim());
    this.tokenClient = null;
  }

  isSignedIn() {
    return Boolean(this.accessToken && Date.now() < this.tokenExpiry);
  }

  async signIn(interactive = true) {
    const clientId = this.getClientId();
    if (!clientId) {
      throw new Error("NO_CLIENT_ID");
    }
    if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
      throw new Error("El script de Google Identity Services aún no ha cargado. Verifica tu conexión.");
    }

    return new Promise((resolve, reject) => {
      this.tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: [
          "https://www.googleapis.com/auth/drive.file",
          "https://www.googleapis.com/auth/userinfo.email",
          "https://www.googleapis.com/auth/userinfo.profile",
        ].join(" "),
        callback: async (resp) => {
          if (resp.error) {
            reject(new Error(resp.error_description || resp.error));
            return;
          }
          this.accessToken = resp.access_token;
          this.tokenExpiry = Date.now() + (Number(resp.expires_in || 3500) - 60) * 1000;
          try {
            await this.fetchUserProfile();
            await this.ensureFolderStructure();
            resolve(this.user);
          } catch (err) {
            reject(err);
          }
        },
        error_callback: (err) => {
          reject(new Error(err?.message || "Inicio de sesión cancelado"));
        },
      });

      this.tokenClient.requestAccessToken({
        prompt: interactive ? "select_account" : "",
      });
    });
  }

  signOut() {
    if (this.accessToken && window.google?.accounts?.oauth2) {
      try {
        window.google.accounts.oauth2.revoke(this.accessToken, () => {});
      } catch {}
    }
    localStorage.removeItem("vv_access_token");
    localStorage.removeItem("vv_token_expiry");
    localStorage.removeItem("vv_user_hint");
    sessionStorage.removeItem("vv_access_token");
    sessionStorage.removeItem("vv_token_expiry");
    this.accessToken = null;
    this.tokenExpiry = 0;
    this.user = null;
    this.folders = { root: null, mp3: null, videos: null, covers: null };
    this.libraryFileId = null;
    for (const url of this.blobCache.values()) {
      URL.revokeObjectURL(url);
    }
    this.blobCache.clear();
  }

  async apiFetch(url, options = {}) {
    if (!this.isSignedIn()) {
      throw new Error("Sesión de Google expirada. Vuelve a iniciar sesión.");
    }
    const headers = new Headers(options.headers || {});
    headers.set("Authorization", `Bearer ${this.accessToken}`);
    const resp = await fetch(url, { ...options, headers });
    if (resp.status === 401) {
      this.accessToken = null;
      throw new Error("Tu sesión de Google expiró. Haz clic en Iniciar sesión nuevamente.");
    }
    return resp;
  }

  async fetchUserProfile() {
    const resp = await this.apiFetch("https://www.googleapis.com/oauth2/v3/userinfo");
    if (!resp.ok) throw new Error("No se pudo obtener el perfil de Google");
    this.user = await resp.json();
    if (this.user?.email) {
      localStorage.setItem("vv_user_hint", this.user.email);
    }
    return this.user;
  }

  async findOrCreateFolder(name, parentId = null) {
    let q = `mimeType='application/vnd.google-apps.folder' and name='${name.replace(/'/g, "\\'")}' and trashed=false`;
    if (parentId) q += ` and '${parentId}' in parents`;
    const searchUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive`;
    const res = await this.apiFetch(searchUrl);
    const data = await res.json();
    if (data.files && data.files.length > 0) {
      return data.files[0].id;
    }

    const meta = {
      name,
      mimeType: "application/vnd.google-apps.folder",
    };
    if (parentId) meta.parents = [parentId];
    const createRes = await this.apiFetch("https://www.googleapis.com/drive/v3/files?fields=id", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(meta),
    });
    const created = await createRes.json();
    if (!created.id) throw new Error(`No se pudo crear la carpeta ${name} en Google Drive`);
    return created.id;
  }

  async ensureFolderStructure() {
    const rootId = await this.findOrCreateFolder("VinylVault");
    const [mp3Id, videosId, coversId] = await Promise.all([
      this.findOrCreateFolder("mp3", rootId),
      this.findOrCreateFolder("videos", rootId),
      this.findOrCreateFolder("covers", rootId),
    ]);
    this.folders = { root: rootId, mp3: mp3Id, videos: videosId, covers: coversId };
    return this.folders;
  }

  async loadLibraryJson() {
    if (!this.folders.root) await this.ensureFolderStructure();
    const q = `name='library.json' and '${this.folders.root}' in parents and trashed=false`;
    const res = await this.apiFetch(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)`
    );
    const data = await res.json();
    if (!data.files || data.files.length === 0) {
      this.libraryFileId = null;
      return { tracks: [] };
    }
    this.libraryFileId = data.files[0].id;
    const dl = await this.apiFetch(
      `https://www.googleapis.com/drive/v3/files/${this.libraryFileId}?alt=media`
    );
    if (!dl.ok) return { tracks: [] };
    const parsed = await dl.json();
    return { tracks: Array.isArray(parsed.tracks) ? parsed.tracks : [] };
  }

  async saveLibraryJson(dbObj) {
    if (!this.folders.root) await this.ensureFolderStructure();
    const content = JSON.stringify(dbObj, null, 2);
    const blob = new Blob([content], { type: "application/json" });

    if (this.libraryFileId) {
      const res = await this.apiFetch(
        `https://www.googleapis.com/upload/drive/v3/files/${this.libraryFileId}?uploadType=media`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: blob,
        }
      );
      if (!res.ok) throw new Error("Error guardando library.json en Drive");
      return this.libraryFileId;
    }

    const uploaded = await this.uploadBlob("library.json", blob, "application/json", this.folders.root);
    this.libraryFileId = uploaded.id;
    return this.libraryFileId;
  }

  async uploadBlob(filename, blob, mimeType, folderId) {
    const metadata = {
      name: filename,
      mimeType: mimeType || blob.type || "application/octet-stream",
      parents: [folderId],
    };
    const boundary = "vinylvault_boundary_" + Math.random().toString(36).slice(2);
    const metaPart =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${metadata.mimeType}\r\n\r\n`;
    const closePart = `\r\n--${boundary}--`;

    const body = new Blob([metaPart, blob, closePart], {
      type: `multipart/related; boundary=${boundary}`,
    });

    const res = await this.apiFetch(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size",
      {
        method: "POST",
        body,
      }
    );
    if (!res.ok) {
      const errTxt = await res.text();
      throw new Error(`Error subiendo ${filename} a Google Drive: ${errTxt.slice(0, 160)}`);
    }
    return await res.json();
  }

  async uploadCoverFromUrl(coverUrl, filenameStem) {
    if (!coverUrl) return null;
    try {
      const resp = await fetch(coverUrl);
      if (!resp.ok) return null;
      const blob = await resp.blob();
      const ext = blob.type.includes("png") ? "png" : "jpg";
      const file = await this.uploadBlob(
        `${filenameStem}.${ext}`,
        blob,
        blob.type || "image/jpeg",
        this.folders.covers
      );
      // Pre-cache blob URL immediately so UI shows it right away
      const objUrl = URL.createObjectURL(blob);
      this.blobCache.set(file.id, objUrl);
      return file.id;
    } catch (err) {
      console.warn("No se pudo subir carátula a Drive:", err);
      return null;
    }
  }

  async getFileBlobUrl(fileId) {
    if (!fileId) return null;
    if (this.blobCache.has(fileId)) {
      return this.blobCache.get(fileId);
    }
    if (this.pendingBlobs.has(fileId)) {
      return this.pendingBlobs.get(fileId);
    }
    const promise = (async () => {
      const res = await this.apiFetch(
        `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`
      );
      if (!res.ok) throw new Error("No se pudo leer archivo desde Google Drive");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      this.blobCache.set(fileId, url);
      this.pendingBlobs.delete(fileId);
      return url;
    })();
    this.pendingBlobs.set(fileId, promise);
    return promise;
  }

  async deleteFile(fileId) {
    if (!fileId) return;
    try {
      await this.apiFetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
        method: "DELETE",
      });
      if (this.blobCache.has(fileId)) {
        URL.revokeObjectURL(this.blobCache.get(fileId));
        this.blobCache.delete(fileId);
      }
    } catch {}
  }
}

window.driveStorage = new GoogleDriveStorage();
