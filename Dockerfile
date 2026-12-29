FROM node:24-alpine
RUN apk add --no-cache libarchive-tools 7zip
WORKDIR /app
COPY package.json build.js server.js gamebanana.js r2.js archive.js packs.js audio.js video.js collab.js gamebanana-client.js maker.js maker.css style.css index.html app.js signal.svg ./
COPY line1.wav line2.wav line3.wav line4.wav line5.wav line6.wav ./
COPY vendor ./vendor
RUN node build.js
ENV NODE_ENV=production \
    VOICEMATH_HOST=0.0.0.0 \
    VOICEMATH_HTTPS=1
EXPOSE 8040
CMD ["npm", "start"]
