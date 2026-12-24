FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

RUN groupadd -g 10001 gdet \
    && useradd -u 10001 -g gdet -m -s /usr/sbin/nologin gdet

WORKDIR /app
COPY pyproject.toml ./
COPY src ./src
RUN pip install --no-cache-dir .

USER 10001:10001

CMD ["python", "-m", "gdet_worker.main"]
