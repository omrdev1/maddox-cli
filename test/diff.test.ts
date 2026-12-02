import { test } from "node:test";
import assert from "node:assert/strict";
import { diffUsages } from "../src/diff.js";
import type { RawUsage } from "../src/extract.js";

function colorUsage(rawValue: string): RawUsage {
  return { file: "Button.tsx", line: 1, kind: "color", rawValue };
}

function diffOne(tokens: Record<string, string>, rawValue: string) {
  return diffUsages([colorUsage(rawValue)], { tokens, motion: [] })[0];
}

test("a hex color matches the hsl token it equals", () => {
  const finding = diffOne({ "--color-background": "hsl(0 0% 100%)" }, "#ffffff");
  assert.equal(finding.severity, "match");
  assert.equal(finding.nearestToken, "--color-background");
});

test("a hex color close to an oklch token is a near-miss", () => {
  const finding = diffOne({ "--color-muted": "oklch(0.985 0 0)" }, "#fcfcfc");
  assert.equal(finding.severity, "near-miss");
  assert.equal(finding.nearestToken, "--color-muted");
});

test("a hex color far from every token stays unrecognized", () => {
  const finding = diffOne({ "--color-background": "hsl(0 0% 100%)" }, "#ff0000");
  assert.equal(finding.severity, "unrecognized");
});

test("non-color tokens are ignored when matching colors", () => {
  const finding = diffOne({ "--text-sm": "0.875rem", "--color-ink": "#111111" }, "#111111");
  assert.equal(finding.severity, "match");
  assert.equal(finding.nearestToken, "--color-ink");
});

function fontSizeUsage(rawValue: string): RawUsage {
  return { file: "Card.css", line: 3, kind: "font-size", rawValue };
}

test("a font size that equals a token once converted to pixels is a match, not a near-miss", () => {
  const [finding] = diffUsages([fontSizeUsage("0.875rem")], { tokens: { "--text-sm": "14px" }, motion: [] });
  assert.equal(finding.severity, "match");
  assert.equal(finding.nearestToken, "--text-sm");
});

test("a font size 2px off a token is still a near-miss", () => {
  const [finding] = diffUsages([fontSizeUsage("2rem")], { tokens: { "--text-headline": "30px" }, motion: [] });
  assert.equal(finding.severity, "near-miss");
});

test("kinds with nothing to compare against produce no findings", () => {
  const usages: RawUsage[] = [
    colorUsage("#123456"),
    fontSizeUsage("12px"),
    { file: "a.ts", line: 1, kind: "motion", rawValue: "0.4" },
  ];
  assert.deepEqual(diffUsages(usages, { tokens: { "--font-sans": "Inter" }, motion: [] }), []);
});

test("each kind is only compared when its own tokens exist", () => {
  const usages: RawUsage[] = [colorUsage("#123456"), fontSizeUsage("12px")];
  const findings = diffUsages(usages, { tokens: { "--color-ink": "#111111" }, motion: [] });
  assert.deepEqual(findings.map((f) => f.kind), ["color"]);
});

test("font sizes are compared only against font-size tokens when the theme has them", () => {
  const tokens = { "--text-sm": "14px", "--radius-lg": "16px", "--spacing-4": "16px" };
  const [finding] = diffUsages([fontSizeUsage("16px")], { tokens, motion: [] });
  assert.equal(finding.severity, "near-miss");
  assert.equal(finding.nearestToken, "--text-sm");
});

test("Tokens Studio style font size names count as font-size tokens", () => {
  const tokens = { "--fontSizes-base": "16px", "--spacing-md": "18px" };
  const [finding] = diffUsages([fontSizeUsage("18px")], { tokens, motion: [] });
  assert.equal(finding.nearestToken, "--fontSizes-base");
  assert.equal(finding.severity, "near-miss");
});

test("with no font-size named tokens, non-typography length tokens still compare", () => {
  const [finding] = diffUsages([fontSizeUsage("16px")], { tokens: { "--size-body": "16px" }, motion: [] });
  assert.equal(finding.severity, "match");
  assert.equal(finding.nearestToken, "--size-body");
});

test("radius and spacing tokens alone do not trigger font-size findings", () => {
  const findings = diffUsages([fontSizeUsage("2.25rem")], {
    tokens: { "--radius": "0.5rem", "--spacing-md": "16px" },
    motion: [],
  });
  assert.deepEqual(findings, []);
});

// A "nearest token" hint is only shown when it is plausibly what the author meant.
// Without a distance gate, near-black pointed at a red token and white at a blue one.
const brandAndDanger = { "--color-brand": "#2563eb", "--color-danger": "#dc2626" };

test("near-black is unrecognized with no nearest token when every token is far away", () => {
  const finding = diffOne(brandAndDanger, "#0a0a0b");
  assert.equal(finding.severity, "unrecognized");
  assert.ok(!("nearestToken" in finding));
});

test("white is unrecognized with no nearest token when every token is far away", () => {
  const finding = diffOne(brandAndDanger, "#fff");
  assert.equal(finding.severity, "unrecognized");
  assert.ok(!("nearestToken" in finding));
});

test("an alpha-suffixed far colour gets no nearest token either", () => {
  const finding = diffOne(brandAndDanger, "#0a0a0b66");
  assert.equal(finding.severity, "unrecognized");
  assert.ok(!("nearestToken" in finding));
});

test("a colour just outside near-miss range keeps its nearest-token hint", () => {
  const finding = diffOne(brandAndDanger, "#3a7af0"); // about 31 RGB away from --color-brand
  assert.equal(finding.severity, "unrecognized");
  assert.equal(finding.nearestToken, "--color-brand");
});

test("a font size far from every font-size token gets no nearest token", () => {
  const [finding] = diffUsages([fontSizeUsage("64px")], { tokens: { "--text-2xl": "1.75rem" }, motion: [] });
  assert.equal(finding.severity, "unrecognized");
  assert.ok(!("nearestToken" in finding));
});

test("a font size just outside near-miss range keeps its nearest-token hint", () => {
  const [finding] = diffUsages([fontSizeUsage("9px")], { tokens: { "--text-xs": "12px" }, motion: [] });
  assert.equal(finding.severity, "unrecognized");
  assert.equal(finding.nearestToken, "--text-xs");
});

test("a spacing value far from every spacing token gets no nearest token", () => {
  const usage: RawUsage = { file: "Card.css", line: 3, kind: "spacing", rawValue: "40px" };
  const [finding] = diffUsages([usage], { tokens: { "--spacing-2": "1rem" }, motion: [] });
  assert.equal(finding.severity, "unrecognized");
  assert.ok(!("nearestToken" in finding));
});

test("a motion duration far from every duration token gets no nearest token", () => {
  const usage: RawUsage = { file: "a.ts", line: 1, kind: "motion", rawValue: "2" };
  const motion = [{ path: "fast.duration", value: 0.3 }];
  const [finding] = diffUsages([usage], { tokens: {}, motion });
  assert.equal(finding.severity, "unrecognized");
  assert.ok(!("nearestToken" in finding));
});

test("a spring param far from every same-named token gets no nearest token", () => {
  const usage: RawUsage = { file: "a.ts", line: 1, kind: "motion", rawValue: "900", leafHint: "stiffness" };
  const motion = [{ path: "spring.stiffness", value: 200 }];
  const [finding] = diffUsages([usage], { tokens: {}, motion });
  assert.equal(finding.severity, "unrecognized");
  assert.ok(!("nearestToken" in finding));
});
