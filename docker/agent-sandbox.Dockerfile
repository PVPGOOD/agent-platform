FROM alpine:3.21

RUN apk add --no-cache \
    bash \
    libarchive-tools \
    unzip \
    7zip \
    ca-certificates \
    curl \
    file \
    git \
    jq \
    nodejs \
    npm \
    patch \
    wget \
    python3 \
    ripgrep \
    tree \
 && bash -c 'curl --version && wget --version && patch --version && bsdtar --version && unzip -v && 7z i' \
 && mkdir -p /opt/sandbox-tools \
 && cd /opt/sandbox-tools \
 && npm init -y >/dev/null 2>&1 \
 && npm install --no-audit --no-fund --omit=dev typescript web-tree-sitter@0.22.6 tree-sitter-wasms \
 && node -e "const ts=require('typescript'); const Parser=require('web-tree-sitter'); (async()=>{ await Parser.init(); const p=new Parser(); const lang=await Parser.Language.load(require.resolve('tree-sitter-wasms/out/tree-sitter-c_sharp.wasm')); p.setLanguage(lang); const tree=p.parse('class A { void M(){} }'); if(!tree.rootNode) process.exit(1); console.log('parsers ok:', ts.version); })().catch(e=>{console.error(e); process.exit(1);});" \
 && npm cache clean --force \
 && adduser -D -u 1000 -s /bin/bash agent \
 && mkdir -p /workspace \
 && chown -R agent:agent /workspace

ENV NODE_PATH=/opt/sandbox-tools/node_modules

USER agent
WORKDIR /workspace

CMD ["sleep", "infinity"]
