import { parseColor } from "./color.js";

export function detectValueKind(value: string): "color" | "font-size" | "spacing" | "motion" {
  if (parseColor(value) !== null) return "color";
  if (/^-?\d+(?:\.\d+)?(?:px|rem|em)$/i.test(value.trim())) return "spacing";
  return "motion";
}
