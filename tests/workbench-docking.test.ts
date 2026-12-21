import test from "node:test";
import assert from "node:assert/strict";
import {
  changeRatio,
  defaultDock,
  hitZone,
  measure,
  movePanel,
  panels,
  validTree,
  type Dock,
} from "../frontends/console/src/pages/workbench/docking.js";

test("workbench snaps to four edges, swaps in the center, and preserves all panels", () => {
  const box = { x: 10, y: 20, w: 200, h: 100 };
  assert.equal(hitZone(box, 12, 70), "left");
  assert.equal(hitZone(box, 206, 70), "right");
  assert.equal(hitZone(box, 110, 25), "top");
  assert.equal(hitZone(box, 110, 119), "bottom");
  assert.equal(hitZone(box, 110, 70), "center");
  for (const a of panels)
    for (const b of panels)
      for (const zone of ["left", "right", "top", "bottom", "center"] as const) {
        const tree = movePanel(defaultDock, a, b, zone);
        assert.ok(validTree(tree));
        const { boxes, dividers } = measure(tree, panels, 1800, 1200);
        assert.equal(dividers.length, 2);
        assert.equal(
          panels.reduce((total, p) => total + boxes[p]!.w * boxes[p]!.h, 0) +
            dividers.reduce((total, d) => total + d.box.w * d.box.h, 0),
          1800 * 1200,
        );
        if (a === b) continue;
        const src = boxes[a]!,
          dest = boxes[b]!;
        if (zone === "left") assert.ok(src.x + src.w < dest.x);
        if (zone === "right") assert.ok(dest.x + dest.w < src.x);
        if (zone === "top") assert.ok(src.y + src.h < dest.y);
        if (zone === "bottom") assert.ok(dest.y + dest.h < src.y);
        if (zone === "center" && a === "sandbox" && b === "trace")
          assert.deepEqual(src, measure(defaultDock, panels, 1800, 1200).boxes.trace);
      }
});
test("hiding panels expands remaining content without discarding saved split ratios", () => {
  const resized = changeRatio(
    defaultDock,
    measure(defaultDock, panels, 1720, 1080).dividers[0]!.branch,
    55,
  );
  const restored: Dock = JSON.parse(JSON.stringify(resized));
  assert.ok(validTree(restored));
  assert.equal(measure(restored, ["chat"], 1720, 1080).boxes.chat?.w, 1720);
  assert.equal(measure(restored, panels, 1720, 1080).boxes.chat?.w, Math.round(1708 * 0.55));
  assert.ok(!validTree({ axis: "y", ratio: 33, first: "chat", second: "chat" }));
  const rows = movePanel(defaultDock, "chat", "trace", "top");
  for (const p of panels) assert.equal(measure(rows, panels, 1720, 1080).boxes[p]?.w, 1720);
  const columns = movePanel(defaultDock, "sandbox", "trace", "right");
  for (const p of panels) assert.equal(measure(columns, panels, 1720, 1080).boxes[p]?.h, 1080);
});
