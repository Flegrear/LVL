// Conservative, display-only heuristic. Not a substitute for authoritative
// provider ratings or the persisted showAdult setting. Never delete saved work.
const ADULT_MARKER = /(?:^|[^\p{L}\p{N}])(?:nsfw|r[\s-]?18|18\+|xxx)(?=$|[^\p{L}\p{N}])/iu;
const ADULT_CLASS = /(?:adults?[\s-]+only|hentai|pornograph(?:y|ic))/iu;
const ADULT_CLASS_ONLY = /^(?:adults?[\s-]+only|hentai|pornograph(?:y|ic))$/iu;
const TAGGED_CLASS = /[\[(]\s*(?:adults?[\s-]+only|hentai|pornograph(?:y|ic))\s*[\])]/iu;

export function isExplicitAdultName(value) {
  if (typeof value !== "string") return false;
  const name = value.trim();
  // Classifications count only as entire values or bracketed labels, not as
  // ordinary title words (e.g. "Hentai Prince" is not an adult-only rating).
  return ADULT_MARKER.test(name)
    || (ADULT_CLASS.test(name) && (ADULT_CLASS_ONLY.test(name) || TAGGED_CLASS.test(name)));
}
