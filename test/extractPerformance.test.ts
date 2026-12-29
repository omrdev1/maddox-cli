// Maddox reads whole minified bundles from live pages. Extraction must stay close to linear in the size of the
// text, however few newlines it has.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractFromContent, colorRoleAt, insideGradient } from "../src/extract.js";
import { parseColor } from "../src/color.js";
import { crawlUrl } from "../src/crawl.js";
import { isSafeReplacement } from "../src/suggestFix.js";
import { parseThemeCss } from "../src/themeCss.js";

const seconds = (fn: () => void) => {
  const t = performance.now();
  fn();
  return (performance.now() - t) / 1000;
};

test("a 300 kB single-line stylesheet with 20,000 colours is extracted in seconds, not minutes", () => {
  const css = ".a{color:#fff;background:#000}".repeat(10_000);
  let n = 0;
  const took = seconds(() => (n = extractFromContent("bundle.css", css).filter((u) => u.kind === "color").length));
  assert.equal(n, 20_000);
  assert.ok(took < 5, `took ${took.toFixed(1)}s`);
});

test("lines and columns are right on multi-line text, including after many lines", () => {
  const lines = Array.from({ length: 500 }, (_, i) => `.r${i} { color: #123456; }`);
  const usages = extractFromContent("a.css", lines.join("\n")).filter((u) => u.kind === "color");
  assert.equal(usages.length, 500);
  assert.deepEqual([usages[0].line, usages[0].column], [1, 14]);
  assert.deepEqual([usages[499].line, usages[499].column], [500, 16]);
});

test("role and gradient detection read the same context as before on ordinary lines", () => {
  const css = ".a { background: linear-gradient(to right, #111111, #222222); color: #333333; }";
  assert.equal(colorRoleAt(css, css.indexOf("#111111")), "bg");
  assert.equal(insideGradient(css, css.indexOf("#222222")), true);
  assert.equal(colorRoleAt(css, css.indexOf("#333333")), "text");
  assert.equal(insideGradient(css, css.indexOf("#333333")), false);
});

test("on a very long line the role still comes from the property just before the colour", () => {
  const filler = ".x{margin:0}".repeat(2_000); // far more than the look-back window
  const css = `${filler}.y{background:#abcdef}`;
  assert.equal(colorRoleAt(css, css.indexOf("#abcdef")), "bg");
});

// Each input below is handled in milliseconds when the work grows in line with its length, and takes several seconds
// when it grows with the square. The limit sits far from both, and the best of three is used, so a busy computer passes.
const LIMIT_SECONDS = 1;

async function assertLinear(run: () => unknown): Promise<void> {
  let best = Infinity;
  for (let attempt = 0; attempt < 3 && best >= LIMIT_SECONDS; attempt++) {
    const t = performance.now();
    await run();
    best = Math.min(best, (performance.now() - t) / 1000);
  }
  assert.ok(best < LIMIT_SECONDS, `took ${best.toFixed(1)}s`);
}

const digits = "1".repeat(50_000);
const spaces = " ".repeat(50_000);
const extractions: [name: string, file: string, content: string][] = [
  ["a long number in a spacing property", "a.css", `.a{padding:${digits}x}`],
  ["a long number that is the whole spacing value", "a.tsx", `x={{ padding: ${digits}. }}`],
  ["a long number in a Tailwind font size", "a.tsx", `text-[${digits}`],
  ["a long number in a Tailwind spacing class", "a.tsx", `p-[${digits}`],
  ["a long number in a JSX font size", "a.tsx", `x={{ fontSize: ${digits}x }}`],
  ["a long run of dashes", "a.css", "-".repeat(50_000)],
  ["a long name with many double dashes", "a.css", "--a".repeat(30_000)],
  ["comments that are never closed", "a.css", "/* ".repeat(100_000)],
  ["long whitespace inside a colour", "a.css", `.a{color:rgb(1${spaces}1)}`],
  ["many token references on one line", "a.css", ".a{color:var(--x)}".repeat(30_000)],
];
for (const [name, file, content] of extractions) {
  test(`extraction is linear for ${name}`, () => assertLinear(() => extractFromContent(file, content)));
}

const themes: [name: string, css: string][] = [
  ["a long run of dashes", `:root{${"-".repeat(50_000)}}`],
  ["comments that are never closed", "/* ".repeat(100_000)],
  ["escaped quotes in a string that is never closed", `"${'\\"'.repeat(60_000)}`],
  ["deeply nested layers", "@layer{".repeat(2_000) + "a{}".repeat(1_000_000) + "}".repeat(2_000)],
  ["long whitespace in a var() that is never closed", `:root{--a:var(--b${spaces}x;}`],
  ["long whitespace in a var() fallback that is never closed", `:root{--a:var(--b,${" ".repeat(4_000)}x(;}`],
  ["references that multiply at every level", `:root{--v0:red;${Array.from({ length: 8 }, (_, i) => `--v${i + 1}:${`var(--v${i}) `.repeat(10)};`).join("")}}`],
  ["a long chain of references", `:root{${Array.from({ length: 1_200 }, (_, i) => `--v${i}:var(--v${i + 1});`).join("")}--v1200:red}`],
  ["a large value that many tokens reference", `:root{--big:${"x".repeat(500_000)};${Array.from({ length: 25_000 }, (_, i) => `--v${i}:var(--big);`).join("")}}`],
];
for (const [name, css] of themes) {
  test(`theme parsing is linear for ${name}`, () => assertLinear(() => parseThemeCss(css)));
}

const numberedTokens = (count: number, value: (i: number) => string) => Array.from({ length: count }, (_, i) => `--v${i}:${value(i)};`).join("");

test("a chain of references of any length ends without an error, and other tokens are kept", () => {
  const css = `:root{--plain:1px;--short:var(--plain);${numberedTokens(100_000, (i) => `var(--v${i + 1})`)}--v100000:red;--last:2px}`;
  return assertLinear(() => {
    const tokens = parseThemeCss(css);
    assert.deepEqual([tokens["--plain"], tokens["--short"], tokens["--v0"], tokens["--last"]], ["1px", "1px", undefined, "2px"]);
  });
});

test("a chain of references deeper than any real theme still resolves", () => {
  assert.equal(parseThemeCss(`:root{${numberedTokens(50, (i) => `var(--v${i + 1})`)}--v50:red}`)["--v0"], "red");
});

test("the text that references expand to stays in proportion to the file, and plain tokens are always kept", () => {
  const css = `:root{--big:${"x".repeat(100_000)};${numberedTokens(20_000, () => "a var(--big)")}--last:2px}`;
  const tokens = parseThemeCss(css);
  const expanded = Object.values(tokens).reduce((total, value) => total + value.length, 0);
  assert.ok(expanded < 40 * css.length, `expanded to ${expanded} characters from ${css.length}`);
  assert.equal(tokens["--last"], "2px");
});

test("colour parsing is linear for long whitespace", () => assertLinear(() => parseColor(`rgb(${" ".repeat(4_000)}x)}`)));

test("checking a replacement is linear for a long number", () => assertLinear(() => isSafeReplacement(`${digits}.1.1px`, "var(--a)")));

const links: [name: string, html: string][] = [
  ["link tags that are never closed", "<link ".repeat(20_000)],
  ["a link tag with many attributes", `<link${' rel="stylesheet"'.repeat(600)}${' href="a"'.repeat(1_200)}`],
];
for (const [name, html] of links) {
  test(`finding stylesheets is linear for ${name}`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response(html));
    await assertLinear(() => crawlUrl("http://page.invalid/"));
  });
}

test("a very long number is still read as one value", () => {
  assert.equal(extractFromContent("a.css", `.a{padding:${digits}px}`)[0].rawValue, `${digits}px`);
});

test("numbers of every shape are read as before", () => {
  const values = (css: string) => extractFromContent("a.css", css).map((u) => u.rawValue);
  assert.deepEqual(values(".a{padding:12px 1.5rem .5em 0.25rem}"), ["12px", "1.5rem", ".5em", "0.25rem"]);
  assert.deepEqual(values(".a{padding:1.px -4px 1.2.3px 5pxx}"), []);
});

test("text around an unclosed comment or string is still read", () => {
  assert.deepEqual(extractFromContent("a.css", "/* a */ .a{color:#abcdef} /* .b{color:#fedcba}").map((u) => u.rawValue), ["#abcdef", "#fedcba"]);
  assert.deepEqual(parseThemeCss(`@x "a \\" 'b';\n:root{--a:red;/* --b:blue; */--c:"/*";--d:1px}`), { "--a": "red", "--c": '"/*"', "--d": "1px" });
});

test("a var() inside a custom property that wraps onto a new line counts as before", () => {
  const refs = (css: string) => extractFromContent("a.css", css).map((u) => u.tokenRef);
  assert.deepEqual(refs(".a{--b:var(--c);color:var(--d)}"), ["--d"]);
  assert.deepEqual(refs(".a{--b:x\n var(--c);color:var(--d)}"), ["--c", "--d"]);
});

test("blocks inside nested layers are read, with or without a closing brace", () => {
  assert.deepEqual(parseThemeCss("@layer a{@supports (x:y){:root{--a:1px}}:root{--b:2px}}:root{--c:3px}"), { "--a": "1px", "--b": "2px", "--c": "3px" });
  assert.deepEqual(parseThemeCss("@layer a{:root{--a:1px"), { "--a": "1px" });
  assert.deepEqual(parseThemeCss("a{}}:root{--a:1px}:root{--b:2px}"), { "--b": "2px" });
});

test("references resolve through several levels and fallbacks", () => {
  assert.deepEqual(parseThemeCss(":root{--a:var(--b);--b:var(--c, 1px);--c:var(--missing , 2px );--d:var(--e);--e:var(--d)}"), { "--a": "2px", "--b": "2px", "--c": "2px" });
});

test("the last stylesheet link in either attribute order is followed", async (t) => {
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL | string) => {
    asked.push(String(url));
    return new Response(asked.length > 1 ? "" : `<link rel="stylesheet" href="/a.css"><LINK HREF='/b.css' data-x rel='stylesheet'/><link rel="icon" href="/c.ico"><link rel="stylesheet"><link href="/d.css" rel="stylesheet" href="/e.css"><link rel="stylesheet" href="/f>g.css">`);
  });
  await crawlUrl("http://page.invalid/");
  assert.deepEqual(asked.slice(1), ["http://page.invalid/a.css", "http://page.invalid/b.css", "http://page.invalid/e.css", "http://page.invalid/f%3Eg.css"]);
});
