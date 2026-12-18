FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY backend ./backend
COPY frontend ./frontend
RUN npm run build
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
# ConversationStore.setup() applies these migrations at startup.
COPY drizzle ./drizzle
USER node
EXPOSE 3001
CMD ["node","dist/backend/src/server.js"]
