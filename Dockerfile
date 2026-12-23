# 我的花园世界 · 挂机托管（2.x 控制台 + 官服 / 支付宝渠道）
# 构建：docker build -t wdhysj-garden:2.1.0 .
# 运行：docker compose up -d   （见 docker-compose.yml）
# 说明：站点零第三方依赖，无需 npm install；全部数据落 /app/data（SQLite、日志、mcp-token、.419g-openid 等）
FROM node:22-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8088 \
    GARDEN_V2_SCHEDULER=1

WORKDIR /app

COPY --chown=node:node site/ /app/

# 数据卷挂载点：/app/data（对应站点里的 site/data）
RUN mkdir -p /app/data && chown node:node /app/data
USER node

VOLUME ["/app/data"]
EXPOSE 8088

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8088/api/v2/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "v2/server.js"]
