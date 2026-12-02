// Regenerates src/tailwindColors.ts: the colours in Tailwind's own default theme, so Maddox can tell a
// Tailwind default (`bg-red-500`) from a colour your theme defines. Run after bumping Tailwind:
//   node scripts/gen-tailwind-colors.mjs path/to/node_modules/tailwindcss/theme.css
import { readFileSync, writeFileSync } from "node:fs";
const src = process.argv[2];
if (!src) throw new Error("usage: node scripts/gen-tailwind-colors.mjs <tailwindcss/theme.css>");
const css = readFileSync(src, "utf8");
const version = JSON.parse(readFileSync(src.replace(/theme\.css$/, "package.json"), "utf8")).version;
const colours = {};
for (const m of css.matchAll(/^\s*(--color-[\w-]+):\s*([^;]+);/gm)) colours[m[1]] = m[2].trim();
const body = Object.entries(colours).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join("\n");
writeFileSync(new URL("../src/tailwindColors.ts", import.meta.url), `// Generated from Tailwind ${version}'s default theme by scripts/gen-tailwind-colors.mjs. Do not edit by hand.
// Browser-safe: plain data. Values keep their original spacing so color.ts can parse them.
export const TAILWIND_DEFAULT_COLORS: Readonly<Record<string, string>> = {
${body}
};
`);
console.log(Object.keys(colours).length, "default colours from Tailwind", version);
