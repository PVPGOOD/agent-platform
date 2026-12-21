import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { WorkspaceRequest } from "@agent-platform/api-contracts";
import { HttpError } from "./errors.js";

// Docker's non-interactive stdin carries JSON frames. The PTY itself lives in
// the container, so a Windows service does not need a native terminal driver.
const bridge = String.raw`
import os,sys,pty,fcntl,termios,struct,json,select,signal
pid,fd=pty.fork()
if pid==0:
 os.environ.update(TERM="xterm-256color",HISTFILE="/dev/null")
 os.execv("/bin/bash",["bash","--noprofile","--norc","-i"])
def resize(c,r):
 fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack("HHHH",r,c,0,0))
resize(int(sys.argv[1]),int(sys.argv[2]))
buf=b""
try:
 while True:
  ready,_,_=select.select([0,fd],[],[],900)
  if not ready: break
  if fd in ready:
   data=os.read(fd,16384)
   if not data: break
   sys.stdout.buffer.write(data)
   sys.stdout.buffer.flush()
  if 0 in ready:
   data=os.read(0,32768)
   if not data: break
   buf+=data
   while b"\n" in buf:
    line,buf=buf.split(b"\n",1)
    frame=json.loads(line)
    resize(frame["cols"],frame["rows"])
    data=frame["data"].encode()
    while data: data=data[os.write(fd,data):]
except OSError:
 pass
finally:
 os.close(fd)
 try: os.kill(pid,signal.SIGHUP)
 except ProcessLookupError: pass
`;
function start(container: string, req: Extract<WorkspaceRequest, { action: "open" }>) {
  const proc = spawn(
    "docker",
    [
      "exec",
      "-i",
      "-w",
      req.path ? "/workspace/" + req.path : "/workspace",
      container,
      "python3",
      "-u",
      "-c",
      bridge,
      String(req.cols),
      String(req.rows),
    ],
    { windowsHide: true },
  );
  let text = "",
    done = false,
    waiting: (() => void) | undefined;
  const append = (data: string) => {
    text += data;
    if (text.length > 262144) text = "\r\n[输出过长，已截断]\r\n" + text.slice(-196608);
    waiting?.();
  };
  proc.stdout.setEncoding("utf8").on("data", append);
  proc.stderr.setEncoding("utf8").on("data", append);
  const finish = () => {
    done = true;
    waiting?.();
  };
  proc.once("error", finish);
  proc.once("close", finish);
  proc.stdin.on("error", finish);
  return {
    revision: req.revision,
    last: Date.now(),
    lastInput: Date.now(),
    write(frame: Extract<WorkspaceRequest, { action: "input" }>) {
      if (done || proc.stdin.writableLength > 131072)
        throw new HttpError(409, "TERMINAL_BUSY", "终端不可用");
      this.lastInput = Date.now();
      proc.stdin.write(
        JSON.stringify({ cols: frame.cols, rows: frame.rows, data: frame.data }) + "\n",
      );
    },
    async poll() {
      if (waiting) throw new HttpError(409, "POLL_PENDING", "已有读取请求");
      if (!done && !text)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => waiting?.(), 12000);
          waiting = () => {
            clearTimeout(timer);
            waiting = undefined;
            resolve();
          };
        });
      const data = text;
      text = "";
      return { action: "poll" as const, data, done };
    },
    close() {
      finish();
      proc.stdin.end();
      setTimeout(() => {
        if (proc.exitCode === null) proc.kill();
      }, 2000).unref();
    },
  };
}

export class WorkspaceTerminals {
  private sessions = new Map<string, ReturnType<typeof start>>();
  private timer = setInterval(() => {
    for (const [id, s] of this.sessions)
      if (Date.now() - s.last > 60000 || Date.now() - s.lastInput > 900000) this.close(id);
  }, 15000).unref();
  open(container: string, input: Extract<WorkspaceRequest, { action: "open" }>) {
    if (this.sessions.size >= 8) throw new HttpError(429, "TOO_MANY_TERMINALS", "终端数量已达上限");
    const id = randomUUID();
    this.sessions.set(id, start(container, input));
    return { action: "open" as const, id };
  }
  async handle(input: Extract<WorkspaceRequest, { action: "input" | "poll" | "close" }>) {
    const s = this.sessions.get(input.id);
    if (!s || s.revision !== input.revision)
      throw new HttpError(410, "TERMINAL_CLOSED", "终端已断开，请重新连接");
    s.last = Date.now();
    if (input.action === "poll") {
      const r = await s.poll();
      if (r.done) this.close(input.id);
      return r;
    }
    if (input.action === "close") this.close(input.id);
    else s.write(input);
    return { action: input.action };
  }
  private close(id: string) {
    this.sessions.get(id)?.close();
    this.sessions.delete(id);
  }
  reset() {
    for (const id of this.sessions.keys()) this.close(id);
  }
  stop() {
    clearInterval(this.timer);
    this.reset();
  }
}
