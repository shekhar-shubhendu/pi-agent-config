import { stripVTControlCharacters } from "node:util";

// Allow for Pi's two status margins, the border and inner padding.
export const reportWidth = () => (process.stdout.columns ?? 80) - 6;

export function frame(lines: string[], measure = (line: string) => stripVTControlCharacters(line).length) {
  const lengths = lines.map(measure);
  const width = Math.max(...lengths);
  const edge = "─".repeat(width + 2);
  const body = lines.map((line, i) => `│ ${line}${" ".repeat(width - lengths[i])} │`);
  return [`╭${edge}╮`, ...body, `╰${edge}╯`].join("\n");
}
