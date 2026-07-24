# 문서 Q&A 봇 — 저장소 전체를 포함해야 함 (봇이 knowledge/ 를 직접 읽음)
FROM node:22-alpine

WORKDIR /app
COPY . .
# package-lock.json 있으면 ci, 없으면 install (템플릿 첫 실행)
RUN cd bot && (npm ci --omit=dev || npm install --omit=dev)

EXPOSE 5050
ENV HOST=0.0.0.0
CMD ["node", "bot/server.js"]
