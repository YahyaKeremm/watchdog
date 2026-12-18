@echo off

REM Use a shortcut of this batch file from anywhere to run the Watchdog.
REM "%~dp0" is the directory of this batch file, so it will always run
REM from the correct directory if you use the shortcut and don't modify
REM the path of the shortcut.

rem Run npm start from this batch file's directory and restart it if it exits.
cd /d "%~dp0"
title Watchdog

:restart

echo.
echo ============================
echo Watchdog starting with npm start...
echo %date% %time%
echo ============================

npm start

echo.
echo ============================
echo Watchdog exited. It will retry in 3 seconds...
echo Retrying in 3 seconds...
echo %date% %time%
echo ============================

timeout /t 3 /nobreak >nul

goto restart