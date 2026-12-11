import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { ISSUE_PRIORITIES } from "../shared/priority.ts";

function rectangles(svg: string): Array<Record<string, number>> {
  return [...svg.matchAll(/<rect\s+([^>]+)\/>/g)].map(([, attributes]) =>
    Object.fromEntries([...attributes.matchAll(/([\w-]+)="([^"]+)"/g)].map(([, name, value]) => [name, Number(value)])),
  );
}

describe("Linear-style priority icons", () => {
  it("provides five distinct serializable SVGs accepted by the Paseo SDK", () => {
    assert.equal(new Set(ISSUE_PRIORITIES.map(({ icon }) => icon.svg)).size, 5);
    for (const { icon } of ISSUE_PRIORITIES) {
      assert.equal(findSvgIconProblem(icon.svg), null);
      assert.match(icon.svg, /viewBox="0 0 16 16"/);
      assert.match(icon.svg, /fill="currentColor"/);
      assert.doesNotMatch(icon.svg, /(?:fill|stroke)="(?!currentColor|none)[^"]+"/);
      assert.deepEqual(JSON.parse(JSON.stringify(icon)), icon);
    }
  });

  it("shows no priority as three equally sized horizontal dashes", () => {
    const dashes = rectangles(ISSUE_PRIORITIES[0].icon.svg);
    assert.equal(dashes.length, 3);
    assert.equal(new Set(dashes.map((dash) => dash.y)).size, 1);
    assert.equal(new Set(dashes.map((dash) => `${dash.width}:${dash.height}`)).size, 1);
    assert.ok(dashes.every((dash) => dash.width > dash.height));
    assert.ok(dashes[0].x < dashes[1].x && dashes[1].x < dashes[2].x);
  });

  it("uses the same three rounded, ascending, baseline-aligned bars with progressively muted bars", () => {
    for (const [index, active] of [[2, 3], [3, 2], [4, 1]]) {
      const bars = rectangles(ISSUE_PRIORITIES[index].icon.svg);
      assert.equal(bars.length, 3);
      assert.ok(bars[0].height < bars[1].height && bars[1].height < bars[2].height);
      assert.equal(new Set(bars.map((bar) => bar.y + bar.height)).size, 1);
      assert.ok(bars.every((bar) => bar.rx > 0 && bar.width === bars[0].width));
      assert.deepEqual(bars.map((bar) => bar.opacity ?? 1), [0, 1, 2].map((bar) => bar < active ? 1 : 0.3));
    }
  });

  it("draws urgency as a filled rounded square with two transparent exclamation cutouts", () => {
    const svg = ISSUE_PRIORITIES[1].icon.svg;
    assert.equal([...svg.matchAll(/<path\b/g)].length, 1);
    assert.match(svg, /fill-rule="evenodd"/);
    const path = svg.match(/\bd="([^"]+)"/)?.[1] ?? "";
    assert.equal([...path.matchAll(/M/g)].length, 3, "outer square, exclamation stem and dot must be separate closed subpaths");
    assert.equal([...path.matchAll(/Z/g)].length, 3);
    assert.match(path, /2\.5 2\.5/);
    assert.doesNotMatch(svg, /<circle|stroke=/);
  });
});
