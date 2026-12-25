@echo off
chcp 65001 >nul
set "FG_SCRIPT=%~dp0probe_server.mjs"
powershell -NoProfile -WindowStyle Hidden -Command "$q = [char]34; Start-Process -WindowStyle Hidden -FilePath 'node' -ArgumentList ($q + $env:FG_SCRIPT + $q + ' --mode baseline')"
