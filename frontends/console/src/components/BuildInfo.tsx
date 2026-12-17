import type { BuildInfo as Build } from "@agent-platform/api-contracts";

declare const __CONSOLE_BUILD__: Build;
export const consoleBuild = __CONSOLE_BUILD__;
const localTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function Revision({ name, build }: { name?: string; build: Build }) {
  const { version, commit, development, timestamp } = build;
  return (
    <div className="build-revision">
      <span>
        {name && `${name} `}
        {version ?? (development ? "开发版" : "版本未记录")}
        {commit && (
          <>
            {" · "}
            <code title={commit}>{commit.slice(0, 7)}</code>
          </>
        )}
      </span>
      <time dateTime={timestamp} title={timestamp}>
        构建时间 {localTime.format(new Date(timestamp))}
      </time>
    </div>
  );
}

export function BuildInfo({
  server,
  detailed = false,
}: {
  server: Build | undefined;
  detailed?: boolean;
}) {
  const same =
    server &&
    consoleBuild.commit &&
    server.commit === consoleBuild.commit &&
    server.version === consoleBuild.version;
  const combined = same && !detailed;
  return (
    <div className="build-info caption numeric">
      <Revision name={combined ? "" : "前端"} build={consoleBuild} />
      {server && !combined && <Revision name="后端" build={server} />}
    </div>
  );
}
