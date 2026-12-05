#!/bin/sh
# Cloudflare on my.ipostal1.com only clears for a real, headful browser, so run
# Chromium against a virtual display instead of headless.
# A killed scrape leaves stale X and profile locks behind; the next launch then
# never reports a devtools endpoint and dies after 30s.
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
rm -f /data/profile/SingletonLock /data/profile/SingletonSocket /data/profile/SingletonCookie

Xvfb :99 -screen 0 1440x1000x24 -nolisten tcp &
export DISPLAY=:99
for i in $(seq 1 40); do
  [ -S /tmp/.X11-unix/X99 ] && break
  sleep 0.25
done

# A killed scrape leaves Chromium's profile locks behind; the next launch then
# never reports a devtools endpoint and dies after 30s.
rm -f /data/profile/SingletonLock /data/profile/SingletonSocket /data/profile/SingletonCookie

exec npm start
