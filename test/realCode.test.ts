// Things real projects do that made Maddox lose tokens or miss values.
import test from "node:test";
import assert from "node:assert/strict";
import { extractFromContent } from "../src/extract.js";
import { diffUsages } from "../src/diff.js";
import { attachSuggestions } from "../src/suggestFix.js";
import { parseThemeCss } from "../src/themeCss.js";

const values = (src: string, file = "a.tsx") => extractFromContent(file, src).map((u) => u.rawValue);
const findings = (src: string) => attachSuggestions(diffUsages(extractFromContent("a.tsx", src), { tokens: { "--color-ink": "#111111" }, motion: [], tailwindDefaults: "flag" })).filter((f) => f.severity !== "match");

test("a glob in an @source path is not the start of a comment", () => {
  const css = `@source "../node_modules/x/dist/*.js";\n@source '../src/**/*.tsx';\n@theme { --color-ink: #111111; /* the "ink" colour's value */ --color-paper: #fafafa; }\n/* end */`;
  assert.deepEqual(parseThemeCss(css), { "--color-ink": "#111111", "--color-paper": "#fafafa" });
});

test("a glob in a source string does not hide the code after it", () => {
  assert.deepEqual(values(`const files = "src/**/*.ts";\nconst a = "bg-[#123456]"; /* note */`), ["#123456"]);
  assert.deepEqual(values(`/* #123456 */ const a = 1; /** #abcdef */`), []);
});

test("colours are found next to the underscores Tailwind uses for spaces", () => {
  assert.deepEqual(values(`"shadow-[0_0_0_1px_rgba(0,0,0,0.08)] bg-[conic-gradient(#A77BFE_0%,#8860D0_50%)]"`), ["#a77bfe", "#8860d0", "rgba(0,0,0,0.08)"]);
  assert.equal(findings(`"bg-[rgb(17_17_17/50%)]"`).length, 0, "underscores separate the numbers, so this is the ink token");
});

test("negative spacing is judged by its size, and only offered a fix that stays valid", () => {
  const f = findings(`<i className="ml-[-0.3rem] -mt-[18px] -mb-4.5 -mx-4 mt-[-16px]" />`);
  assert.deepEqual(f.map((x) => [x.rawValue, x.suggestion]), [["0.3rem", undefined], ["18px", "length:calc(var(--spacing)*4)"], ["mb-4.5", "mb-4"]]);
});

test("rounding between colour formats is not drift, a hex one step off a hex token is", () => {
  assert.equal(findings(`"bg-[oklch(0.1776_0_0)]"`).length, 0);
  assert.equal(findings(`"bg-[#121110]"`).length, 1);
});
