FROM node:24-bookworm-slim
WORKDIR /opt/application
COPY server.js run.sh ./
RUN sed -i 's/\r$//' run.sh && chmod +x run.sh
ENV PORT=8000
EXPOSE 8000
CMD ["/opt/application/run.sh"]
