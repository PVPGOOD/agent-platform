// The same fixed helper runs in an isolated Docker job and in the configured host workspace.
// libarchive only decodes to stdout. It never chooses filesystem paths, permissions or links.
export const archiveScript = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = fs.realpathSync(".");
const limit = 128 * 1024 * 1024;
const utf8 = new TextDecoder("utf8", {fatal:true});
const fail = message => { throw new Error(message); };
function parts(name) {
  if (name.startsWith("/") || /[\\:\x00-\x1f]/.test(name)) fail("压缩包包含非法路径");
  const list = name.split("/").filter(s => s && s !== ".");
  if (list.length > 48 || list.some(s => s === ".." || /[. ]$/.test(s) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))) fail("压缩包路径越界或不兼容");
  return list;
}
function decode(file) {
  const exe = process.platform === "win32" ? path.join(process.env.SystemRoot,"System32","tar.exe")
    : ["/usr/bin/bsdtar","/bin/bsdtar","/usr/local/bin/bsdtar",...(process.platform==="darwin"?["/usr/bin/tar"]:[])].find(p=>fs.existsSync(p));
  if (!exe) fail("缺少 bsdtar，请安装 libarchive-tools 或更新沙箱镜像");
  const result = spawnSync(exe,["--format=pax","-cf","-","@"+file], {
    windowsHide:true,timeout:30000,maxBuffer:limit+16*1024*1024,stdio:["ignore","pipe","pipe"],
    env:{LANG:"C.UTF-8",SystemRoot:process.env.SystemRoot}
  });
  if (result.error?.code === "ENOBUFS") fail("解压数据超过限制");
  if (result.error?.code === "ETIMEDOUT") fail("解压超时");
  if (result.error || result.status !== 0) {
    const reason = String(result.stderr);
    if (/passphrase|password|encrypt/i.test(reason)) fail("不支持加密压缩包");
    if (/invalid option|unknown archive format|unrecognized option/i.test(reason)) fail("需要 libarchive 的 bsdtar");
    fail("压缩包损坏、缺少分卷或压缩方法不受支持");
  }
  return result.stdout;
}
// Read only regular files and directories from the newly generated POSIX pax stream.
// Ignore owners, modes, extended attributes and timestamps.
function parse(buf) {
  const entries = [];
  const seen = new Set();
  let total=0, nextName;
  for (let pos=0;pos+512<=buf.length;) {
    const header = buf.subarray(pos,pos+512);
    if (header.every(b=>b===0)) break;
    pos+=512;
    const field=(start,end)=>header.subarray(start,end).toString("utf8").split("\0")[0];
    const rawSize=field(124,136).trim();
    if (!/^[0-7]+$/.test(rawSize)) fail("不支持的文件长度");
    const size=parseInt(rawSize,8);
    if (pos+size>buf.length) fail("解压数据不完整");
    const data=buf.subarray(pos,pos+size);
    pos+=Math.ceil(size/512)*512;
    const type=header[156];
    if (type===120) {
      for(let i=0;i<data.length;) {
        const space=data.indexOf(32,i);
        const n=Number(data.subarray(i,space).toString("ascii"));
        if(space<i || !Number.isSafeInteger(n) || n<=space-i+1 || i+n>data.length) fail("无效的扩展头");
        const record=data.subarray(space+1,i+n-1);
        if(record.subarray(0,5).toString()==="path=") nextName=utf8.decode(record.subarray(5));
        if(/^(GNU\.sparse|size=|linkpath=|hdrcharset=BINARY)/.test(record.subarray(0,32).toString())) fail("不支持稀疏、链接或特殊编码条目");
        i+=n;
      }
      continue;
    }
    if (![0,48,53].includes(type)) fail("拒绝链接或特殊文件");
    const name=nextName??[field(345,500),field(0,100)].filter(Boolean).join("/");
    nextName=undefined;
    const list=parts(name);
    if(!list.length && type===53) continue;
    const relative=list.join("/");
    const key=relative.normalize("NFC").toLowerCase();
    if (!relative || relative.includes("\uFFFD") || seen.has(key)) fail("重复或无效的条目路径");
    seen.add(key);
    total+=size;
    if (total>limit || seen.size>4096) fail("超过 128 MiB 或 4096 项限制");
    entries.push({relative,directory:type===53,data});
  }
  if(!entries.length) fail("压缩包为空或无法读取");
  return {entries,total};
}
let target;
try {
  const relative=parts(process.argv[1]);
  let source=root;
  for(const part of relative) {
    source=path.join(source,part);
    if(fs.lstatSync(source).isSymbolicLink()) fail("不允许通过链接读取压缩包");
  }
  const stat=fs.statSync(source);
  if(!stat.isFile() || stat.size>100*1024*1024) fail("需要不超过 100 MiB 的普通压缩文件");
  const header=Buffer.alloc(512);
  const fd=fs.openSync(source,"r");
  try {fs.readSync(fd,header,0,512,0);} finally {fs.closeSync(fd);}
  const magic=header.toString("hex",0,8);
  if (!/^(504b0304|504b0506|377abcaf271c|526172211a07|1f8b|425a68|fd377a585a00)/.test(magic) && header.toString("ascii",257,262)!=="ustar") fail("压缩包损坏或格式不受支持");
  const {entries,total}=parse(decode(source));
  target=fs.mkdtempSync(path.join(root,"extracted-"));
  for(const e of entries) {
    const file=path.join(target,e.relative);
    fs.mkdirSync(e.directory?file:path.dirname(file),{recursive:true,mode:0o700});
    if(!e.directory) fs.writeFileSync(file,e.data,{flag:"wx",mode:0o600});
  }
  console.log(JSON.stringify({untrusted:true,directory:path.basename(target),bytes:total,
    files:entries.filter(e=>!e.directory).length,entries:entries.slice(0,30).map(e=>e.relative+(e.directory?"/":"")),truncated:entries.length>30}));
} catch (error) {
  if(target) fs.rmSync(target,{recursive:true,force:true});
  console.error(error.code ? "无法读取压缩包或写入目标目录 ("+error.code+")" : error.message);
  process.exitCode=1;
}
`;
