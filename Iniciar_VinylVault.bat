@echo off
title VinylVault — Reproductor de Vinilos & Descargador YouTube
cd /d "%~dp0"
echo Iniciando VinylVault en http://127.0.0.1:8765 ...
start "" "http://127.0.0.1:8765"
".venv\Scripts\python.exe" app.py
pause
