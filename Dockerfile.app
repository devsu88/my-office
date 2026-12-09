# BOZZA — Dockerfile.app per my-office (Strada A, non testato)
# Due stadi: prima il frontend React+Vite con Node 26, poi il backend
# Python 3.12 + uv. Il backend serve anche il frontend compilato, come oggi.
# All'avvio, se i modelli mancano nel volume condiviso, l'entrypoint lancia
# scripts/download_models.sh rispondendo "y" alla conferma (oggi interattiva).

FROM node:26-bookworm-slim AS frontend
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim
ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv
WORKDIR /src
COPY backend/ ./backend/
COPY scripts/download_models.sh ./scripts/download_models.sh
COPY --from=frontend /src/frontend/dist ./frontend/dist
RUN cd backend && uv sync --frozen
# Entrypoint: scarica i modelli se mancano, poi avvia uvicorn su :8000.
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
EXPOSE 8000
ENTRYPOINT ["docker-entrypoint.sh"]
# uvicorn va lanciato da backend/ (lì sta pyproject.toml e il modulo app.main).
CMD ["sh", "-c", "cd backend && uv run uvicorn app.main:app --host 0.0.0.0 --port 8000"]
