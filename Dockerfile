FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY server.js ./
COPY scripts ./scripts
COPY public ./public

RUN mkdir -p /app/data && chown -R node:node /app

ENV NODE_ENV=production
ENV PORT=3000
ENV TZ=Asia/Taipei
ENV SQLITE_PATH=/app/data/penghu_vgi_prod.sqlite

USER node

EXPOSE 3000

CMD ["node", "--no-warnings", "server.js"]
