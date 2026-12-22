FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645
WORKDIR /app

COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production \
	&& rm -rf /root/.bun/install/cache

COPY tsconfig.json ./
COPY src ./src

RUN addgroup -S appactor && adduser -S appactor -G appactor

USER appactor

EXPOSE 3000
ENV NODE_ENV=production
ENV PORT=3000

CMD ["bun", "run", "src/index.ts"]
