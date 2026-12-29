/**
 * Shared HTML escaping, Italian month names, and chat Markdown normalization
 * used consistently across web dashboards, Telegram, and WhatsApp adapters.
 */

export const ITALIAN_MONTHS = [
  "Gennaio",
  "Febbraio",
  "Marzo",
  "Aprile",
  "Maggio",
  "Giugno",
  "Luglio",
  "Agosto",
  "Settembre",
  "Ottobre",
  "Novembre",
  "Dicembre",
] as const;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Normalizes LLM Markdown into compact single-asterisk chat formatting supported cleanly
 * by both Telegram legacy Markdown and WhatsApp text rendering.
 */
export function normalizeChatMarkdown(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const heading = line.match(/^\s*#{1,6}\s+(.+?)\s*$/);
      if (heading) {
        const cleanTitle = heading[1]!.replace(/^\*+|\*+$/g, "").trim();
        return `*${cleanTitle}*`;
      }
      return line.replace(/^([ \t]*)[*-][ \t]+/, "$1• ");
    })
    .join("\n")
    .replace(/\*\*([^*\n]+)\*\*/g, "*$1*")
    .replace(/__([^_\n]+)__/g, "_$1_")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
