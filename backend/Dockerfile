FROM python:3.13-slim AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app
ARG OS_PATCH_EPOCH=2026-12-17
RUN : "${OS_PATCH_EPOCH}" \
    && apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
COPY requirements.txt ./
RUN python -m pip install --upgrade pip==26.3 \
    && python -m pip install -r requirements.txt \
    && useradd --create-home --uid 10001 app \
    && mkdir -p /var/lib/alphazee/catalog-media/staging /var/lib/alphazee/catalog-media/objects \
    && chown -R app:app /var/lib/alphazee/catalog-media
ENV CATALOG_MEDIA_ROOT=/var/lib/alphazee/catalog-media
RUN install -d -o app -g app -m 0700 /var/run/alphazee-decoder /var/run/alphazee-catalog-decoder \
    /var/run/alphazee-receipt-decoder /var/lib/alphazee-decoder
COPY --chown=app:app alembic.ini ./
COPY --chown=app:app alembic ./alembic
COPY --chown=app:app app ./app
COPY --chown=app:app scripts ./scripts
RUN python -m pip check && python -m pip uninstall --yes pip
USER app

HEALTHCHECK --interval=20s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/v1/ready', timeout=3).close()"

EXPOSE 8000
ARG RELEASE_SHA=development
ENV RELEASE_SHA=$RELEASE_SHA
LABEL org.opencontainers.image.revision=$RELEASE_SHA
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-proxy-headers"]
