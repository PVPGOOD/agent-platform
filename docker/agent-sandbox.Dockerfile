FROM alpine:3.21

RUN apk add --no-cache \
    bash \
    ca-certificates \
    curl \
    file \
    git \
    jq \
    nodejs \
    ripgrep \
    tree \
 && adduser -D -u 1000 -s /bin/bash agent \
 && mkdir -p /workspace \
 && chown -R agent:agent /workspace

USER agent
WORKDIR /workspace

CMD ["sleep", "infinity"]
