FROM node:24-bookworm-slim

WORKDIR /app

# Copy dependency definitions first for better caching
COPY package*.json ./

# Deterministic install using package-lock.json
RUN npm ci --omit=dev

# Copy app source
COPY . .

EXPOSE 3101

CMD ["node", "server.js"]
