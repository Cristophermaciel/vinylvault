# VinylVault — Vinilos 3D, YouTube MP3/MP4 y Almacenamiento en Google Drive

Reproductor web estilo **Vinyl Solutions** con estantería 3D de vinilos, caja de discos (*Record Crate*), carátulas volteables 3D, tocadiscos interactivo con aguja arrastrable y VU Meter LED en tiempo real.

Todo el almacenamiento (**MP3, Videos MP4, Carátulas HD y biblioteca `library.json`**) vive en el **Google Drive personal de cada usuario** dentro de su carpeta `Mi Unidad/VinylVault/`.

---

## 1. Publicar la interfaz en GitHub Pages

1. Crea un repositorio nuevo en GitHub (por ejemplo `vinylvault`) y sube los archivos de esta carpeta:
   ```bash
   git init
   git add .
   git commit -m "VinylVault con Google Drive"
   git branch -M main
   git remote add origin https://github.com/TU_USUARIO/vinylvault.git
   git push -u origin main
   ```
2. En GitHub, ve a **Settings → Pages**:
   - **Source**: `Deploy from a branch`
   - **Branch**: `main` / `/ (root)` → **Save**
3. Tu app quedará online en `https://TU_USUARIO.github.io/vinylvault/`.

---

## 2. Configurar el Login con Google y Google Drive (gratis, 2 minutos)

Para que cualquier usuario pueda iniciar sesión con su correo de Google y guardar/reproducir desde su propio Drive:

1. Entra a [Google Cloud Console](https://console.cloud.google.com/) y crea un proyecto nuevo (ej. `VinylVault`).
2. Ve a **APIs y servicios → Biblioteca** y habilita **Google Drive API**.
3. Ve a **APIs y servicios → Pantalla de consentimiento de OAuth**:
   - Tipo: **Externo** → completa el nombre (`VinylVault`) y tu correo.
   - En **Permisos (Scopes)** agrega `.../auth/drive.file`, `userinfo.email` y `userinfo.profile`.
   - En **Usuarios de prueba** agrega los correos Gmail que usarán la app (o pulsa *Publicar aplicación*).
4. Ve a **APIs y servicios → Credenciales → Crear credenciales → ID de cliente de OAuth**:
   - Tipo de aplicación: **Aplicación web**.
   - En **Orígenes autorizados de JavaScript**, agrega:
     - `https://TU_USUARIO.github.io`
     - `http://127.0.0.1:8765` (si también pruebas en local)
5. Copia el **Client ID** (`xxxx.apps.googleusercontent.com`) y pégalo en `config.js` (campo `GOOGLE_CLIENT_ID`) antes de hacer `git push`, o directamente dentro de la app en el botón **⚙ Configuración**.

---

## 3. Descargar directo de YouTube → Google Drive

GitHub Pages solo sirve archivos estáticos (HTML/JS/CSS), por lo que no puede ejecutar `yt-dlp` ni `ffmpeg` dentro del navegador.

- **Sin servidor extra**: ya puedes iniciar sesión con Google y **subir MP3/MP4** desde tu PC o celular directo a tu Google Drive (con búsqueda automática de carátulas HD).
- **Con descargador de YouTube directo a tu Google Drive**:
  - **En la nube (gratis)**: despliega este mismo repositorio en [Render](https://render.com/) o [Railway](https://railway.app/) como **Web Service (Docker)** — el `Dockerfile` ya incluye Python + `ffmpeg` + `yt-dlp`. Copia la URL que te den (ej. `https://vinylvault-api.onrender.com`) y pégala en `config.js` (`YOUTUBE_BACKEND_URL`) o en **⚙ Configuración**.
  - **En tu PC local**: haz doble clic en `Iniciar_VinylVault.bat` y conéctate desde `http://127.0.0.1:8765` (o pega `http://127.0.0.1:8765` en **⚙ Configuración** desde GitHub Pages).

Al descargar una canción de YouTube, el servidor convierte el MP3 (con carátula ID3 embebida) y el Video MP4, los sube **directamente a la carpeta `VinylVault/` del Google Drive del usuario** y elimina los archivos temporales del servidor al instante.
