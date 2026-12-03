FROM node:24-bookworm-slim
WORKDIR /app
COPY server.js .
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
