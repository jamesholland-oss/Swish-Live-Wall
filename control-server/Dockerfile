FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts
COPY *.js ./
COPY portal ./portal
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
EXPOSE 8080
# Mount a dedicated persistent writable volume at /data. The service must
# not share the production Beta 38 state or credentials in staging.
CMD ["node","server-wrapper.js"]
