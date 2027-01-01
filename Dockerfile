FROM node:18-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js upload-relay.js ./

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080

# Northflank routes the public endpoint to this container port.  Keeping this
# explicit also makes the image work without a platform-provided PORT value.
EXPOSE 8080

CMD ["node", "server.js"]
