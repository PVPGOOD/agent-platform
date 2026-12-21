// Fixed Node program shared by the two runtimes. Paths are argv data, never shell input.
export const browseScript = String.raw`
const fs=require("node:fs"),path=require("node:path");
const [action,relative,offset]=process.argv.slice(1);
const root=fs.realpathSync(".");
const visible=name=>name && name===name.trim() && name!=="." && name!==".." && name.toLowerCase()!==".workspace-trash" &&
 !/[\\/:\x00-\x1f]/.test(name) && !/^(\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|\.git-credentials|id_rsa|id_ed25519|master\.key|.*\.(pem|p12|key))$/i.test(name);
let target=root;
for(const part of relative?relative.split("/"):[]){
 if(!visible(part))throw Error("path");
 target=path.join(target,part);
 if(action==="upload" && !fs.existsSync(target))continue;
 if(fs.lstatSync(target).isSymbolicLink())throw Error("link");
}
const rel=path.relative(root,fs.realpathSync(action==="upload"?path.dirname(target):target));
if(rel===".."||rel.startsWith(".."+path.sep)||path.isAbsolute(rel))throw Error("outside");
if(action==="upload"){
 const buf=fs.readFileSync(0);
 if(!relative||buf.length>8388608)throw Error("size");
 fs.writeFileSync(target,buf,{flag:"wx",mode:0o600});
 console.log(JSON.stringify({bytes:buf.length}));
}else if(action==="delete"){
 const folder=path.join(root,".workspace-trash");
 if(!relative||target===root)throw Error("root");
 if(!fs.existsSync(folder))fs.mkdirSync(folder,{mode:0o700});
 if(!fs.lstatSync(folder).isDirectory()||fs.realpathSync(folder)!==folder)throw Error("trash");
 const key=require("node:crypto").randomUUID();
 const dest=path.join(folder,key);
 fs.mkdirSync(dest);
 fs.renameSync(target,path.join(dest,path.basename(target)));
 console.log(JSON.stringify({trash:".workspace-trash/"+key+"/"+path.basename(target)}));
}else if(action==="list"){
 const entries=fs.readdirSync(target,{withFileTypes:true})
 .filter(e=>visible(e.name)&&(e.isFile()||e.isDirectory()))
 .map(e=>({name:e.name,directory:e.isDirectory()}))
 .sort((a,b)=>Number(b.directory)-Number(a.directory)||a.name.localeCompare(b.name));
 console.log(JSON.stringify({entries:entries.slice(+offset,+offset+200),total:entries.length}));
}else{
 if(!fs.lstatSync(target).isFile())throw Error("file");
 const fd=fs.openSync(target,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
 const bytes=fs.fstatSync(fd).size,buf=Buffer.alloc(65536);
 const n=fs.readSync(fd,buf,0,buf.length,0);
 const png=n>=24&&buf.subarray(0,8).toString("hex")==="89504e470d0a1a0a"&&bytes<=4*1024*1024&&buf.readUInt32BE(16)*buf.readUInt32BE(20)<=24000000?fs.readFileSync(fd).toString("base64"):undefined;
 fs.closeSync(fd);
 const data=buf.subarray(0,n),binary=data.includes(0);
 console.log(JSON.stringify({bytes,binary,png,text:binary?"":data.toString("utf8"),truncated:bytes>n}));
}
`;
