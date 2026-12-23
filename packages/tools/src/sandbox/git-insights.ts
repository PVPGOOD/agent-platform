/**
 * Self-contained Node.js script executed inside the workspace (host or Alpine container)
 * to analyze `.git` history (earliest maintenance date, recent commits with timestamps,
 * structured diffs, authors, monthly activity, file hotspots, and single-file history),
 * auto-unshallowing shallow clones when needed.
 */
export const SANDBOX_GIT_INSIGHTS_SCRIPT = String.raw`
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const payload = JSON.parse(process.argv[1] || "{}");
const action = payload.action || "overview";
const targetPath = (payload.path || "").replace(/^\/+|\/+$/g, "");
const ref = (payload.ref || "").trim();
const since = payload.since || "";
const until = payload.until || "";
const limit = Math.max(1, Math.min(100, Number(payload.limit) || 20));
const autoUnshallow = payload.unshallow !== false;
const includeEmail = payload.includeEmail === true;

function git(args, allowFail = false) {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      maxBuffer: 12 * 1024 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFail) return null;
    throw new Error((err && err.stderr ? String(err.stderr) : String(err)).trim());
  }
}

const inside = git(["rev-parse", "--is-inside-work-tree"], true);
if (inside !== "true") {
  throw new Error("当前目录不是 git 仓库");
}

let isShallow = git(["rev-parse", "--is-shallow-repository"], true) === "true";
let unshallowNote = undefined;
if (isShallow && autoUnshallow) {
  const fetched = git(["fetch", "--unshallow"], true);
  if (fetched !== null) {
    isShallow = false;
    unshallowNote = "检测到浅克隆，已自动执行 git fetch --unshallow 拉取完整历史";
  } else {
    unshallowNote = "当前为浅克隆且自动 unshallow 失败，统计仅覆盖本地已有提交";
  }
}

const rangeArgs = [];
if (since) rangeArgs.push("--since=" + since);
if (until) rangeArgs.push("--until=" + until);
const pathArgs = targetPath ? ["--", targetPath] : [];

function parseCommitLines(raw) {
  if (!raw) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => {
    const [sha, iso, author, email, ...rest] = line.split("\t");
    return {
      sha,
      date: iso,
      author,
      ...(includeEmail && email ? { email } : {}),
      subject: rest.join("\t"),
    };
  });
}

function getFirstCommit(extraArgs) {
  const raw = git(["log", "--format=%h%x09%aI%x09%an%x09%ae%x09%s", ...extraArgs], true);
  if (!raw) return null;
  const lines = raw.split(/\r?\n/).filter(Boolean);
  return parseCommitLines(lines[lines.length - 1])[0] || null;
}

const selection = { since: since || null, until: until || null, path: targetPath || null, isShallow };
// Only report positive ancestry evidence. Bound the walk even on very large repositories.
function tagEvidence(commits) {
  const names = (git(["tag","--merged","HEAD","--sort=-creatordate"],true)||"")
    .split(/\r?\n/).filter(Boolean).slice(0,5);
  return names.flatMap(tag=>{
    const history = git(["log","-100","--format=%h%x09%cI","refs/tags/"+tag,"--"],true);
    if(!history) return [];
    const rows=history.split(/\r?\n/).map(line=>line.split("\t"));
    const hashes=new Set(rows.map(([sha])=>sha));
    return [{tag,taggedCommit:rows[0][0],commitDate:rows[0][1],
      containsSample:commits.filter(c=>hashes.has(c.sha)).map(c=>c.sha)}];
  });
}

if (action === "profile") {
  if (ref) throw new Error("profile 统计当前 HEAD，不能指定 ref");
  const head = git(["rev-parse", "--verify", "HEAD"]);
  const branch = git(["branch","--show-current"]);
  // Stream large logs instead of mistaking maxBuffer overflow for an empty history.
  const child = require("node:child_process").spawn("git",
    ["log","--no-show-signature","--format=%h%x09%ct%x09%aN%x09%aE%x09%P%x09%s", ...rangeArgs,head,"--",...(targetPath?[targetPath]:[])],
    {windowsHide:true,stdio:["ignore","pipe","inherit"]});
  const authors = new Map(), months = new Map(), days30 = new Map(), activeAuthors90d = new Set(), commitTimes = [], prefixCounts = new Map(), recentMerges = [], recentSubjects = [];
  const asOfMs = Date.now();
  const ms30d = 30 * 86400000, ms90d = 90 * 86400000, ms180d = 180 * 86400000;
  let firstCommit=null, latestCommit=null, totalCommits=0, mergeCommits=0, commits30d=0, commits90d=0, commits180d=0;
  const lines = require("node:readline").createInterface({input:child.stdout, crlfDelay:Infinity});
  lines.on("line",line=>{
    const [sha,time,author,email,parents,...subject]=line.split("\t");
    const tsMs=Number(time)*1000;
    const date=new Date(tsMs).toISOString();
    const month=date.slice(0,7);
    const merge=parents.includes(" ");
    const subjText=subject.join(" ").slice(0,120);
    const suspectedBot=/\[bot\]$/i.test(author);
    const key=(email||author||"unknown").toLowerCase();
    const identity=authors.get(key)||{author:author.slice(0,80),suspectedBot,commits:0,merges:0};
    identity.commits++;
    if(merge) {mergeCommits++;identity.merges++;}
    authors.set(key,identity);
    if (Number.isFinite(tsMs)) {
      commitTimes.push(tsMs);
      const age = asOfMs - tsMs;
      if (age <= ms180d && age >= -86400000) commits180d++;
      if (age <= ms90d && age >= -86400000) {
        commits90d++;
        if (!suspectedBot) activeAuthors90d.add(key);
      }
      if (age <= ms30d && age >= -86400000) {
        commits30d++;
        const dayKey = date.slice(0, 10);
        const dayBucket = days30.get(dayKey) || { date: dayKey, ordinary: 0, merges: 0, subjects: [] };
        if (merge) dayBucket.merges++;
        else dayBucket.ordinary++;
        if (dayBucket.subjects.length < 3) dayBucket.subjects.push(subjText.slice(0, 64));
        days30.set(dayKey, dayBucket);
      }
    }
    const sample={sha,date,subject:subjText};
    if(!firstCommit||date<firstCommit.date)firstCommit=sample;
    if(!latestCommit||date>latestCommit.date)latestCommit=sample;
    if(totalCommits<30){
      const pm=/^([a-z][a-z0-9_-]{1,15})(?:\([^)]+\))?!?:/.exec(subjText);
      const pKey=pm?pm[1].toLowerCase():(merge?"merge":"other");
      prefixCounts.set(pKey,(prefixCounts.get(pKey)||0)+1);
      if(recentSubjects.length<12) recentSubjects.push({sha,date,author:author.slice(0,40),subject:subjText});
    }
    if((merge||/#\d+/.test(subjText))&&recentMerges.length<8){
      recentMerges.push({sha,date,subject:subjText});
    }
    const bucket=months.get(month)||{month,ordinary:0,merges:0};
    if(merge) bucket.merges++;
    else {bucket.ordinary++; if(!bucket.sample||date>bucket.sample.date)bucket.sample=sample;}
    months.set(month,bucket);
    totalCommits++;
  });
  child.on("close",code=>{
    if(code!==0)throw new Error("Git 历史读取失败，不能汇总");
    const monthly=[],samples=[];
    let peak=null;
    if(firstCommit){
      const cursor=new Date(firstCommit.date.slice(0,7)+"-01T00:00:00Z");
      const end=latestCommit.date.slice(0,7);
      while(cursor.toISOString().slice(0,7)<=end){
        const month=cursor.toISOString().slice(0,7);
        const {ordinary=0,merges=0,sample}=months.get(month)||{};
        if(sample)samples.push(sample);
        const row={month,ordinary,merges};
        monthly.push(row);
        if(ordinary&&(!peak||ordinary>peak.ordinary))peak=row;
        cursor.setUTCMonth(cursor.getUTCMonth()+1);
        if(monthly.length>120000)throw new Error("Git 月份超出范围");
      }
    }
    const identities=[...authors.values()].sort((a,b)=>b.commits-a.commits);
    const humanIdentities=identities.filter(a=>!a.suspectedBot);
    const busBase=humanIdentities.length>0?humanIdentities:identities;
    const busTotal=busBase.reduce((acc,a)=>acc+a.commits,0);
    let busAcc=0, minAuthorsFor50Percent=0;
    for(const a of busBase){
      busAcc+=a.commits;
      minAuthorsFor50Percent++;
      if(busAcc>=busTotal*0.5) break;
    }
    const top1SharePercent=busTotal?Math.round((busBase[0].commits/busTotal)*1000)/10:0;

    commitTimes.sort((a,b)=>a-b);
    let longestGapDays=0;
    for(let i=1;i<commitTimes.length;i++){
      const gap=(commitTimes[i]-commitTimes[i-1])/86400000;
      if(gap>longestGapDays) longestGapDays=gap;
    }
    longestGapDays=Math.round(longestGapDays*10)/10;
    const daysSinceLastCommit=latestCommit?Math.max(0,Math.round(((asOfMs-Date.parse(latestCommit.date))/86400000)*10)/10):null;
    const recentTags=(git(["tag","--merged","HEAD","--sort=-creatordate"],true)||"")
      .split(/\r?\n/).filter(Boolean).slice(0,6)
      .map(tag=>{
        const row=git(["log","-1","--format=%h%x09%cI","refs/tags/"+tag,"--"],true);
        if(!row) return {tag};
        const [taggedCommit,commitDate]=row.split("\t");
        return {tag,taggedCommit,commitDate};
      });
    const mergeRatio=totalCommits?Math.round((mergeCommits/totalCommits)*1000)/1000:0;
    const last30dByDay=[...days30.values()].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,31);

    const areaRaw=git(["log","-n","30","--name-only","--pretty=format:",...rangeArgs,head,"--",...(targetPath?[targetPath]:[])],true)||"";
    const areaCounts=new Map();
    for(const line of areaRaw.split(/\r?\n/)){
      const fp=line.trim();
      if(!fp) continue;
      const parts=fp.split("/");
      const area=parts.length>=2?parts.slice(0,2).join("/"):parts[0];
      areaCounts.set(area,(areaCounts.get(area)||0)+1);
    }
    const topAreas=[...areaCounts.entries()].sort((a,b)=>b[1]-a[1]).slice(0,8).map(([area,touches])=>({area,touches}));
    const topPrefixes=[...prefixCounts.entries()].sort((a,b)=>b[1]-a[1]).slice(0,8).map(([prefix,count])=>({prefix,count}));

    // Evenly spaced active months are leads, not inferred milestones.
    const count=Math.min(6,samples.length,limit);
    const examples=Array.from({length:count},(_,i)=>samples[Math.round(i*(samples.length-1)/Math.max(1,count-1))]);
    process.stdout.write(JSON.stringify({
      action,head,branch,selection,isShallow,note:unshallowNote,
      basis:"HEAD 可达历史，提交时间 UTC，首末按时间。按 mailmap 作者邮箱（缺失用名称）计身份，含疑似 [bot]，不等于人数。样本是等距活跃月的末次普通提交。",
      totalCommits,mergeCommits,uniqueAuthors:authors.size,suspectedBots:identities.filter(a=>a.suspectedBot).length,
      busFactor:{minAuthorsFor50Percent,top1SharePercent},
      maintenance:{asOf:new Date(asOfMs).toISOString(),daysSinceLastCommit,commits30d,commits90d,commits180d,activeAuthors90d:activeAuthors90d.size,longestGapDays,mergeRatio,recentTags,last30dByDay},
      recentFocus:{windowCommits:Math.min(30,totalCommits),topPrefixes,topAreas,recentMerges,recentSubjects},
      topAuthors:identities.slice(0,Math.min(limit,8)),firstCommit,latestCommit,examples,peak,monthly
    }));
  });
}
if (action === "overview") {
  const totalCommits = Number.parseInt(git(["rev-list", "--count", "HEAD", ...rangeArgs, ...pathArgs], true) || "0", 10);
  const firstCommit = getFirstCommit([...rangeArgs, ...pathArgs]);
  const latestRaw = git(["log", "-n", "1", "--format=%h%x09%aI%x09%an%x09%ae%x09%s", ...rangeArgs, ...pathArgs], true);
  const latestCommit = parseCommitLines(latestRaw)[0] || null;
  let spanDays = 0;
  if (firstCommit && latestCommit) {
    spanDays = Math.max(0, Math.round((Date.parse(latestCommit.date) - Date.parse(firstCommit.date)) / 86400000));
  }
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], true) || "HEAD";
  const branches = (git(["branch", "-r"], true) || "").split(/\r?\n/).filter(Boolean).length;
  const tags = (git(["tag"], true) || "").split(/\r?\n/).filter(Boolean).length;

  const shortlog = (git(["shortlog", "-sne", "HEAD", ...rangeArgs, ...pathArgs], true) || "")
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, 8)
    .map((line) => {
      const m = line.trim().match(/^(\d+)\s+(.+?)\s+<([^>]+)>$/);
      return m
        ? { commits: Number.parseInt(m[1], 10), author: m[2], ...(includeEmail ? { email: m[3] } : {}) }
        : null;
    })
    .filter(Boolean);

  process.stdout.write(JSON.stringify({
    action,
    root: path.basename(process.cwd()),
    branch,
    isShallow,
    ...(unshallowNote ? { note: unshallowNote } : {}),
    selection,
    totalCommits,
    remoteBranches: branches,
    tags,
    firstCommit,
    latestCommit,
    maintenanceSpanDays: spanDays,
    topAuthors: shortlog,
  }));
  process.exit(0);
}

if (action === "authors") {
  const raw = git(["log", "--format=%aI%x09%an%x09%ae", ...rangeArgs, ...pathArgs], true) || "";
  const map = new Map();
  let total = 0;
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    const [date, author, email] = line.split("\t");
    total++;
    const key = author || email || "unknown";
    const cur = map.get(key) || {
      author: key,
      ...(includeEmail && email ? { email } : {}),
      commits: 0,
      firstCommitAt: date,
      latestCommitAt: date,
    };
    cur.commits++;
    if (date < cur.firstCommitAt) cur.firstCommitAt = date;
    if (date > cur.latestCommitAt) cur.latestCommitAt = date;
    map.set(key, cur);
  }
  const authors = [...map.values()]
    .sort((a, b) => b.commits - a.commits)
    .slice(0, limit)
    .map((a) => ({ ...a, sharePercent: total ? Math.round((a.commits / total) * 1000) / 10 : 0 }));
  process.stdout.write(JSON.stringify({ action, selection, isShallow, totalCommits: total, uniqueAuthors: map.size, authors }));
  process.exit(0);
}

if (action === "activity") {
  const raw = git(["log", "--format=%aI", ...rangeArgs, ...pathArgs], true) || "";
  const byMonth = new Map();
  let total = 0;
  let last30Days = 0;
  const asOf = Date.now();
  const cutoff = asOf - 30 * 86400000;
  for (const date of raw.split(/\r?\n/).filter(Boolean)) {
    total++;
    const month = date.slice(0, 7);
    byMonth.set(month, (byMonth.get(month) || 0) + 1);
    if (Date.parse(date) >= cutoff && Date.parse(date)<=asOf) last30Days++;
  }
  const months = [...byMonth.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, commits]) => ({ month, commits }));
  const peak = [...months].sort((a, b) => b.commits - a.commits)[0] || null;
  process.stdout.write(JSON.stringify({
    action,
    isShallow,
    totalCommits: total,
    selection,
    last30DaysWindow:{from:new Date(cutoff).toISOString(),to:new Date(asOf).toISOString(),date:"author"},
    last30DaysCommits: last30Days,
    peakMonth: peak,
    monthly: months,
  }));
  process.exit(0);
}

if (action === "hotspots") {
  const raw = git(["log", "--name-only", "--pretty=format:", ...rangeArgs, ...pathArgs], true) || "";
  const counts = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const file = line.trim();
    if (!file) continue;
    counts.set(file, (counts.get(file) || 0) + 1);
  }
  const files = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([file, touches]) => ({ file, touches }));
  process.stdout.write(JSON.stringify({ action, isShallow, uniqueFilesTouched: counts.size, hotspots: files }));
  process.exit(0);
}

if (action === "recent_commits") {
  const count = Math.min(50, limit);
  const head=git(["rev-parse","--verify","HEAD"]);
  const totalCommits=Number(git(["rev-list","--count",...rangeArgs,head,"--",...(targetPath?[targetPath]:[])]));
  const raw = git(
    [
      "log",
      "-n",
      String(count),
      "--format=%x1e%H%x09%h%x09%aI%x09%cI%x09%an%x09%ae%x09%s",
      "--numstat",
      ...rangeArgs,head,
      ...pathArgs,
    ]
  );
  const commits = [];
  const hourBuckets = Object.create(null);
  const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const weekdayBuckets = Object.create(null);
  for (const block of raw.split("\x1e")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const lines = trimmed.split(/\r?\n/);
    const header = lines[0] || "";
    const [sha, shortSha, authorDate, committerDate, author, email, ...subjectParts] = header.split("\t");
    if (!sha) continue;
    const files = [];
    let insertions = 0;
    let deletions = 0;
    for (let i = 1; i < lines.length; i++) {
      const statLine = lines[i].trim();
      if (!statLine) continue;
      const parts = statLine.split("\t");
      if (parts.length < 3) continue;
      const ins = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
      const del = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
      insertions += ins;
      deletions += del;
      files.push({ path: parts.slice(2).join("\t"), insertions: ins, deletions: del });
    }
    const hourMatch = /T(\d{2}):/.exec(authorDate || "");
    if (hourMatch) {
      const h = hourMatch[1];
      hourBuckets[h] = (hourBuckets[h] || 0) + 1;
    }
    const parsedTs = Date.parse(authorDate || "");
    if (Number.isFinite(parsedTs)) {
      const wd = weekdayNames[new Date(parsedTs).getUTCDay()];
      weekdayBuckets[wd] = (weekdayBuckets[wd] || 0) + 1;
    }
    const maxFiles = count > 20 ? 3 : 5;
    const topFiles = [...files]
      .sort((a, b) => (b.insertions + b.deletions) - (a.insertions + a.deletions))
      .slice(0, maxFiles)
      .map((f) => f.path + " (+" + f.insertions + "/-" + f.deletions + ")");
    commits.push({
      sha: shortSha || sha.slice(0, 8),
      authorDate,
      ...(committerDate && committerDate !== authorDate ? { committerDate } : {}),
      author,
      ...(includeEmail && email ? { email } : {}),
      subject: subjectParts.join("\t"),
      filesChanged: files.length,
      insertions,
      deletions,
      files: topFiles,
      ...(files.length > maxFiles ? { filesTruncated: true } : {}),
    });
  }
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], true) || "HEAD";
  process.stdout.write(JSON.stringify({
    action,
    root: path.basename(process.cwd()),
    branch,
    isShallow,
    selection,
    head,totalCommits,count: commits.length,truncated:totalCommits>commits.length,
    coverage:"totalCommits 是所选范围总数，count 是返回明细数（最多 50），无需分段重数。",
    tagEvidence:tagEvidence(commits),
    tagScope:"本地 HEAD 可达的近期标签。commitDate 是标签指向提交的日期，不是发版时间。containsSample 仅列已核实包含的样本，未列出不代表不包含。",
    statsScope: "insertions/deletions 是整次提交合计，单文件只用 files 中该路径的 (+/-)；作者名不代表独立人数。",
    commits,
    hourDistribution: hourBuckets,
    weekdayDistribution: weekdayBuckets,
  }));
  process.exit(0);
}

if (action === "diff") {
  const totalCommits = Number.parseInt(git(["rev-list", "--count", "HEAD"], true) || "0", 10);
  let resolvedRef = ref;
  if (!resolvedRef) {
    const span = Math.min(3, Math.max(0, totalCommits - 1));
    resolvedRef = span > 0 ? "HEAD~" + span + "..HEAD" : "HEAD";
  }
  const isRange = resolvedRef.includes("..");
  const logRaw = git(
    [
      "log",
      ...(isRange ? [resolvedRef] : ["-n", "1", resolvedRef]),
      "--format=%h%x09%aI%x09%an%x09%ae%x09%s",
      ...pathArgs,
    ],
    true,
  ) || "";
  const commits = logRaw
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, 30)
    .map((line) => {
      const [shortSha, authorDate, author, email, ...rest] = line.split("\t");
      return {
        sha: shortSha,
        shortSha,
        authorDate,
        author,
        ...(includeEmail && email ? { email } : {}),
        subject: rest.join("\t"),
      };
    });

  const pathSpec = targetPath
    ? ["--", targetPath]
    : ["--", ".", ":(exclude)*lock*", ":(exclude)*.min.*", ":(exclude)*.map"];
  const rawStat = isRange
    ? git(["diff", "--stat", resolvedRef, ...pathSpec], true) || ""
    : git(["show", "--stat", "--format=", resolvedRef, ...pathSpec], true) || "";
  const stat = rawStat.length > 2500 ? rawStat.slice(0, 2500) + "\n...(stat truncated)" : rawStat;
  const fullPatch = isRange
    ? git(["diff", resolvedRef, ...pathSpec], true) || ""
    : git(["show", "--format=", "--patch", resolvedRef, ...pathSpec], true) || "";
  const MAX_PATCH_CHARS = 6500;
  const patchTruncated = fullPatch.length > MAX_PATCH_CHARS;
  const patch = patchTruncated
    ? fullPatch.slice(0, MAX_PATCH_CHARS) + "\n...(diff truncated, total " + fullPatch.length + " chars; pass path to focus on a specific file)"
    : fullPatch;
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], true) || "HEAD";
  process.stdout.write(JSON.stringify({
    action,
    root: path.basename(process.cwd()),
    branch,
    ref: resolvedRef,
    ...(targetPath ? { path: targetPath } : {}),
    commits,
    stat,
    patch,
    patchTruncated,
    totalPatchChars: fullPatch.length,
  }));
  process.exit(0);
}

if (action === "file_history") {
  if (!targetPath) throw new Error("file_history 操作需要提供 path");
  const totalTouches = Number.parseInt(git(["rev-list", "--count", "HEAD", ...rangeArgs, "--", targetPath], true) || "0", 10);
  const createdCommit = getFirstCommit(["--follow", "--", targetPath]);
  const recentRaw = git(["log", "--follow", "-n", String(limit), "--format=%h%x09%aI%x09%an%x09%ae%x09%s", ...rangeArgs, ...pathArgs], true);
  process.stdout.write(JSON.stringify({
    action,
    path: targetPath,
    isShallow,
    totalTouches,
    createdCommit,
    recentCommits: parseCommitLines(recentRaw),
  }));
  process.exit(0);
}

if (action !== "profile") throw new Error("不支持的 action: " + action);
`;
