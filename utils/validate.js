function isAllowedRedirect(uri) {
  if (typeof uri !== "string" || !uri) return false;
  if (uri.startsWith("com.companion.desktop://auth/callback")) return true;
  try {
    const url = new URL(uri);
    const local =
      url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return local && (url.protocol === "http:" || url.protocol === "https:");
  } catch {
    return false;
  }
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

module.exports = { isAllowedRedirect, isNonEmptyString };
