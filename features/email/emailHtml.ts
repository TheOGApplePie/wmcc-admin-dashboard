import "server-only";

export const escapeHtml = (input: string) => input
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

export const htmlParagraphs = (input: string) => input.trim().split(/\n\s*\n/).filter(Boolean)
  .map(text => `<p>${escapeHtml(text).replaceAll("\n", "<br>")}</p>`).join("");
