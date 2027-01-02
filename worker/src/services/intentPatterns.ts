/**
 * Shared intent/activation regexes and DM privacy copy.
 * Single source of truth imported by both `BotOrchestrator` and HTTP webhook routes
 * to prevent regex drift across entrypoints.
 */

export const WASTE_QUESTION_RE =
  /\b(dove\s+(si\s+|posso\s+|lo\s+|la\s+|li\s+|le\s+)?(butt|gett|mett)|dove\s+va\b|che\s+bidone|quale\s+bidone|come\s+(si\s+)?(smalt|differenzi)|cos['’]?è\b)/i;

export const REGULATION_KEYWORD_RE =
  /\b(regolamento|dizionario|guida\s+(alla\s+)?differenziata|dove\s+lo\s+butto|regole\s+(di\s+)?conferimento)\b/i;

export const IMPORT_CALENDAR_RE =
  /\b(importa|copia\s+(uguale|esatt\w*|quest\w*)?|turnazione\s+attuale|calendario\s+(esistente|condominiale|turni))\b/i;

export const UNMENTIONED_CONFIRM_CANCEL_RE =
  /^(confermo|si confermo|sì confermo|ok confermo|procedi|annulla|no annulla|annullo)[!.,\s]*$/i;

export const FALLBACK_CONFIRM_RE =
  /^(confermo|si|sì|si confermo|sì confermo|ok confermo|procedi)[!.,\s]*$/i;

export const FALLBACK_CANCEL_RE =
  /^(annulla|no|no annulla|annullo|lascia stare)[!.,\s]*$/i;

function damerauLevenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2]![j - 2]! + cost);
      }
      dp[i]![j] = val;
    }
  }
  return dp[m]![n]!;
}

function normalizeSingleAlphaWord(text: string): string | null {
  const cleaned = text.trim().replace(/[!.,\s]+$/g, "").toLowerCase();
  if (!cleaned || !/^[a-zà-ÿ]+$/i.test(cleaned)) return null;
  return cleaned;
}

const CONFIRM_FUZZY_TARGETS = ["confermo", "conferma", "procedi"] as const;
const CANCEL_FUZZY_TARGETS = ["annulla", "annullo"] as const;
const ALL_CONFIRM_CANCEL_FUZZY_TARGETS = [
  ...CONFIRM_FUZZY_TARGETS,
  ...CANCEL_FUZZY_TARGETS,
] as const;

export function isFuzzyConfirmReply(text: string): boolean {
  if (FALLBACK_CONFIRM_RE.test(text)) return true;
  const word = normalizeSingleAlphaWord(text);
  if (!word || word.length < 6) return false;
  return CONFIRM_FUZZY_TARGETS.some((t) => damerauLevenshteinDistance(word, t) <= 1);
}

export function isFuzzyCancelReply(text: string): boolean {
  if (FALLBACK_CANCEL_RE.test(text)) return true;
  const word = normalizeSingleAlphaWord(text);
  if (!word || word.length < 5) return false;
  return CANCEL_FUZZY_TARGETS.some((t) => damerauLevenshteinDistance(word, t) <= 1);
}

export function isNearConfirmOrCancelTypo(text: string): boolean {
  const word = normalizeSingleAlphaWord(text);
  if (!word || word.length < 5) return false;
  return ALL_CONFIRM_CANCEL_FUZZY_TARGETS.some(
    (t) => damerauLevenshteinDistance(word, t) <= 2
  );
}

export const PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY =
  `🔒 *Informazioni condominiali non disponibili in chat privata*\n\n` +
  `Per motivi di privacy, in chat diretta non fornisco né modifico informazioni sui condomini, sui gruppi configurati, sui nuclei o sui turni.\n\n` +
  `• Per turni, calendario, scambi o configurazioni, scrivimi direttamente nel *gruppo del tuo condominio* citandomi.\n` +
  `• Qui in privato posso comunque aiutarti con dubbi sulla raccolta differenziata (es. _dove buttare un rifiuto_, foto dell'oggetto o */regolamento*).`;

export const DM_GROUP_QUERY_RE =
  /\b(?:quanti|quali|elenco|lista|nomi|info|informazioni|dettagli|stato|configuraz\w*|membri|partecipanti)\b[\s\S]{0,40}\b(?:condomin\w*|grupp\w*|nucle[oi]|turn[oi]|calendari\w*|comun[ei])\b|\b(?:condomin\w*|grupp\w*)\b[\s\S]{0,25}\b(?:configurat\w*|attivi|gestit\w*|registrat\w*|salvat\w*|presenti|esistenti)\b|\b(?:a\s+chi\s+tocca|chi\s+(?:è|e)\s+di\s+turno|prossim[oi]\s+turn[oi]|mio\s+turno|che\s+comune\s+(?:è|e)\s+(?:impostato|configurato))\b/i;

export const DM_CONDO_SHIFT_BLOCK_RE =
  /\b(?:turn[oi]|condomin\w*|grupp\w*|nucle[oi]|tocca\s+a|chi\s+(?:è|e)\s+di\s+turno|scambi\w*|calendario\s+condominiale|link\s+calendario|\.ics\b|ics\b)\b/i;

export const DM_PUBLIC_COLLECTION_RE =
  /\b(?:porta\s+a\s+porta|ritiro|raccolta|passan?o|circoscrizion\w*|quartier\w*|zona|stradari\w*|cassonett\w*|amia|isola\s+ecologica|ecocentro|ecosportello|ecomobile|ingombrant\w*|sfalci)\b/i;

export const DM_GREETING_ONLY_RE =
  /^(?:\/(?:start|inizia)(?:@\w+)?|ciao|salve|buongiorno|buonasera|buonanotte|hey|ehi|hello|hi|eccomi)[!.,?\s]*$/i;

/** Private-chat questions about messages sent by the bot itself (who received them, similar messages, etc.). */
export const DM_BOT_MESSAGE_META_RE =
  /\b(?:quest[oa]\s+messaggio|(?:tuo|vostro)\s+messaggio|messagg[io]\s+(?:simil[ei]|automatic[oi]|del\s+bot|di\s+ecoturni|inviat[oi]|mandat[oi])|(?:inviat|mandat|spedit|arrivat)[oaie]\s+(?:anche\s+)?(?:a|ad|agli|alle)\s+altr[ie]|riepilog(?:o|hi)\s+(?:annual[ei]|di\s+fine\s+anno)\s+(?:inviat|mandat|spedit)\w*|a\s+chi\s+(?:è|e|hai|avete)\s+(?:stato\s+|stati\s+)?(?:inviat|mandat|spedit)\w*)/i;

export const DM_META_OR_ACK_RE =
  /^(?:grazie(?:\s+mille|\s+tant[eo])?|ok(?:ay)?|va\s+bene|perfetto|capito|chiaro|ottimo|bene|top|super|d['’]accordo|s[ìi]|no|ciao|salve|buongiorno|buonasera|buonanotte|arrivederci|a\s+presto|chi\s+sei|come\s+funzion[ai]|cosa\s+(?:sai|puoi)\s+fare|che\s+cos['’][eè]\s+ecoturni|aiuto|comandi)[!.,?\s]*$/i;

export const DM_ELLIPTICAL_WASTE_RE =
  /^(?:(?:e|ma|invece|anche|pure)\s+(?:il|lo|la|l['’]|i|gli|le|un|uno|una|un['’]|del|dello|della|dei|degli|delle|questo|questa|questi|queste)\s+[^?]{2,70}\??|(?:e|invece|anche|pure)\s+[a-zà-ÿ0-9'’\-]+(?:\s+[a-zà-ÿ0-9'’\-]+){0,5}\?)$/i;

export const DM_ELLIPTICAL_EXCLUDE_RE =
  /\b(?:bot|ecoturni|comandi|aiuto|comune|citt[àa]|regolamento|riepilogo|wrapped|tu|te|chi|come|cosa|perch[eé])\b/i;

export const MULTI_MUNICIPALITY_DM_REG_REPLY =
  "ℹ️ Fai parte di più gruppi in Comuni diversi: per consultare il regolamento del tuo Comune qui in chat privata imposta prima il tuo comune personale con `/comune <Nome>` (es. `/comune NomeComune`), oppure scrivi */regolamento* nel gruppo del condominio interessato.";
