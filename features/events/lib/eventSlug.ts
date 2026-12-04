/** Produce a URL-safe default while leaving manually entered slugs untouched. */
export function eventSlug(title: string): string {
  return title.normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z ]/g, "")
    .trim()
    .replace(/ +/g, "-");
}
