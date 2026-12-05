FROM node:20-slim

WORKDIR /app

COPY package*.json ./

RUN npm install

# System deps go before the source copy so code edits do not invalidate them.
RUN apt-get update && apt-get install -y \
  chromium \
  fonts-liberation \
  libasound2 \
  libatk-bridge2.0-0 \
  libatk1.0-0 \
  libcups2 \
  libxkbcommon0 \
  libxcomposite1 \
  libxdamage1 \
  libxrandr2 \
  xdg-utils \
  libgbm1 \
  xvfb \
  xauth

ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
ENV HEADLESS=false
ENV BROWSER_PROFILE_DIR=/data/profile

RUN mkdir -p /data/profile

COPY . .

# Cloudflare on my.ipostal1.com only clears for a real, headful browser, so run
# Chromium inside a virtual display instead of headless.
CMD ["sh", "start.sh"]