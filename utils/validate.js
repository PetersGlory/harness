function isAllowedRedirect(uri) {
  if (typeof uri !== "string" || !uri) return false;
  if (uri.startsWith("com.companion.desktop://auth/callback")) return true;
  try {
    const url = new URL(uri);
    const isLoopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    const allowLoopback = process.env.NODE_ENV !== "production";
    return isLoopback && allowLoopback && (url.protocol === "http:" || url.protocol === "https:");
  } catch {
    return false;
  }
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isSupportedPkceMethod(method) {
  return method === undefined || method === null || method === "" || method === "S256";
}

module.exports = { isAllowedRedirect, isNonEmptyString, isSupportedPkceMethod };
