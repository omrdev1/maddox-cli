// audit(), auditUrl() and checkContent(): the entry points that turn a project or a live page into findings.
// Kept in their own file so the CLI and the Maddox dashboard's @maddox/core share one copy.
import { scanSource, scanFiles, isScannable } from "./scan.js";
import { extractFromContent, type RawUsage } from "./extract.js";
import { crawlUrl } from "./crawl.js";
import { diffUsages, countHiddenDrift, countIgnoredTailwindDefaults, countUncheckedSizes } from "./diff.js";
import { checkStates } from "./stateCheck.js";
import { attachSuggestions } from "./suggestFix.js";
import type { Finding, GroundTruth, ScanResult, StateContract } from "./types.js";

// The ignored count is only reported when the mode is "ignore" and something was actually left out.
function withIgnoredCount(result: ScanResult, ignored: number, groundTruth: GroundTruth): ScanResult {
  return groundTruth.tailwindDefaults === "flag" || ignored === 0 ? result : { ...result, tailwindDefaultsIgnored: ignored };
}

/** What the findings do not cover. Each count is left out when it is zero. */
export function coverage(usages: RawUsage[], ignored: RawUsage[], groundTruth: GroundTruth): Pick<ScanResult, "sizesUnchecked" | "hiddenByIgnore"> {
  const sizesUnchecked = countUncheckedSizes(usages, groundTruth);
  const hiddenByIgnore = countHiddenDrift(ignored, groundTruth);
  return { ...(sizesUnchecked ? { sizesUnchecked } : {}), ...(hiddenByIgnore ? { hiddenByIgnore } : {}) };
}

/** The same, for one file's text. */
export function contentCoverage(file: string, content: string, groundTruth: GroundTruth) {
  return coverage(extractFromContent(file, content), extractFromContent(file, content, true), groundTruth);
}

export async function audit(
  rootDir: string,
  groundTruth: GroundTruth,
  stateContract?: StateContract,
  ignorePatterns: string[] = []
): Promise<ScanResult> {
  const usages = await scanSource(rootDir, ignorePatterns);
  const findings = diffUsages(usages, groundTruth);
  // A palette or spacing class only counts as a checked usage when its mode is "flag"; otherwise it must not change
  // which files count as scanned, so the default report stays exactly what it was.
  const scannedFiles = new Set(
    usages.filter((u) => (!u.paletteClass && u.spacingStep === undefined) || groundTruth.tailwindDefaults === "flag").map((u) => u.file)
  );

  if (stateContract) {
    const files = await scanFiles(rootDir, ignorePatterns);
    findings.push(...checkStates(files, stateContract));
    for (const f of files) scannedFiles.add(f.file);
  }

  attachSuggestions(findings);

  const uncovered = coverage(usages, await scanSource(rootDir, ignorePatterns, true), groundTruth);
  return withIgnoredCount({ findings, filesScanned: scannedFiles.size, ...uncovered }, countIgnoredTailwindDefaults(usages, groundTruth), groundTruth);
}

/**
 * The production-aware counterpart to audit(): fetches a live page (plus
 * its same-origin stylesheets) instead of walking local source files, and
 * diffs what's actually shipped against the same ground truth. No state
 * contract here — component-state completeness is a source-code question
 * (is the state referenced anywhere in this file's source), which has no
 * equivalent for a fetched, already-rendered page.
 */
export async function auditUrl(pageUrl: string, groundTruth: GroundTruth): Promise<ScanResult> {
  const { usages, sourcesScanned } = await crawlUrl(pageUrl);
  const findings = diffUsages(usages, groundTruth);
  attachSuggestions(findings);
  return withIgnoredCount({ findings, filesScanned: sourcesScanned.length, ...coverage(usages, [], groundTruth) }, countIgnoredTailwindDefaults(usages, groundTruth), groundTruth);
}

/**
 * Checks one file's text (on disk or proposed) exactly as audit() would check
 * that file within `rootDir`. Returns null when a scan would skip the file
 * (unsupported extension, test or story file, ignored path).
 */
export function checkContent(
  rootDir: string,
  relativePath: string,
  content: string,
  groundTruth: GroundTruth,
  options: { stateContract?: StateContract; ignorePatterns?: string[] } = {}
): Finding[] | null {
  if (!isScannable(rootDir, relativePath, options.ignorePatterns)) return null;
  const file = relativePath.replace(/\\/g, "/");
  const findings = diffUsages(extractFromContent(file, content), groundTruth);
  if (options.stateContract) findings.push(...checkStates([{ file, content }], options.stateContract));
  attachSuggestions(findings);
  return findings;
}
