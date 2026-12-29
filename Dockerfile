FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

# 零第三方依赖：只需要 Node.js 22.5+ 自带的 node:sqlite 与内置模块
COPY package.json ./
COPY server ./server
COPY public ./public
COPY scripts ./scripts
COPY data/source ./data/source
COPY data/ammo-weapons.json ./data/ammo-weapons.json

# 不声明 VOLUME，避免挂载卷覆盖镜像内 data/ammo-weapons.json 映射表；
# 如需持久化 SQLite，可在运行时挂载到 /data 并设置 DB_PATH=/data/app.db
EXPOSE 3000

CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
