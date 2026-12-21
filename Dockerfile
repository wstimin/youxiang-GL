FROM --platform=$BUILDPLATFORM node:22-alpine AS dependencies
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && mkdir -p public/vendor && cp node_modules/lucide/dist/umd/lucide.js public/vendor/lucide.js

FROM node:22-alpine
WORKDIR /app
ARG APP_REVISION
ENV NODE_ENV=production APP_REVISION=$APP_REVISION
LABEL io.codemail.update-contract="compose-v1-schema-1"
COPY --from=dependencies /app ./
COPY src ./src
COPY public ./public
USER node

EXPOSE 3000
CMD ["node", "src/server.js"]
