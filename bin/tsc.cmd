@echo off
rem tsc shim shipped with the hands plugin.
rem No global npm here, so find a usable typescript and forward args.
rem Do NOT fall back to PATH: this bin dir is prepended to PATH, that would loop.
setlocal
set "TS="
if exist "%~dp0..\node_modules\typescript\bin\tsc" set "TS=%~dp0..\node_modules\typescript\bin\tsc"
if not defined TS if exist "K:\WhaleLifeUpstream\node_modules\typescript\bin\tsc" set "TS=K:\WhaleLifeUpstream\node_modules\typescript\bin\tsc"
if not defined TS if exist "K:\WhaleLife\node_modules\typescript\bin\tsc" set "TS=K:\WhaleLife\node_modules\typescript\bin\tsc"
if not defined TS (
  echo tsc: typescript not found 1>&2
  exit /b 127
)
node "%TS%" %*
exit /b %ERRORLEVEL%
