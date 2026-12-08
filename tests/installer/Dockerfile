FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates jq procps util-linux curl && rm -rf /var/lib/apt/lists/*
COPY commands.py /fixtures/commands.py
RUN chmod 0755 /fixtures/commands.py
ENTRYPOINT ["python3", "/fixtures/commands.py", "run"]
