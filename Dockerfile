FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.js ./
COPY public ./public
VOLUME /data
EXPOSE 8080
CMD ["node", "server.js"]
