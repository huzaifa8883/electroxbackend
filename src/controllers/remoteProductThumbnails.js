// Only the two known store media folders are eligible for this offline cache.
// Web requests NEVER fetch remote URLs; the administrator runs the prewarm script.
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { detectFormat, encodeWebp, MAX_BYTES } = require("./productImageWebp");
const remoteDir = path.join(__dirname, "..", "..", "uploads", "remote-thumbnails");
const allowedHosts = new Set(["electrox.pk", "www.electrox.pk", "voltbank.pk", "www.voltbank.pk"]);

function trustedMediaUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim().startsWith("//") ? "https:" + value.trim() : value.trim());
    if (url.protocol === "http:") url.protocol = "https:";
    if (url.protocol !== "https:" || url.port || url.username || url.password || !allowedHosts.has(url.hostname)) return null;
    if (!url.pathname.startsWith("/wp-content/uploads/") || !/\.(jpe?g|png|webp|gif|bmp|tiff?|ico|avif|heic|heif)$/i.test(url.pathname)) return null;
    url.hash = "";
    return url.href;
  } catch { return null; }
}
function remoteFilename(value) {
  const url = trustedMediaUrl(value);
  return url ? createHash("sha256").update(url).digest("hex") + ".webp" : null;
}
function imageSources(product) {
  return [...new Set([product.image_url, ...(Array.isArray(product.images) ? product.images : [])].filter(v => typeof v === "string" && v.trim()))];
}
async function addCachedThumbnails(rows) {
  return Promise.all(rows.map(async product => {
    const entries = await Promise.all(imageSources(product).map(async source => {
      const filename = remoteFilename(source);
      if (!filename) return null;
      const found = await fs.stat(path.join(remoteDir, filename)).catch(() => null);
      return found?.isFile() && found.size > 0 ? [source, "/uploads/remote-thumbnails/" + filename] : null;
    }));
    const available = entries.filter(Boolean);
    return available.length ? { ...product, thumbnail_urls: Object.fromEntries(available) } : product;
  }));
}

async function cacheRemoteThumbnail(value, refresh = false) {
  const url = trustedMediaUrl(value);
  if (!url) throw new Error("Not an approved store media URL");
  const file = path.join(remoteDir, remoteFilename(value));
  const stat = await fs.stat(file).catch(() => null);
  if (!refresh && stat?.size > 0 && Date.now() - stat.mtimeMs < 7 * 86400000) return false;
  let current = url;
  let response;
  const signal = AbortSignal.timeout(25000);
  for (let i = 0; i < 4; i++) {
    response = await fetch(current, { redirect: "manual", signal, headers: { Accept: "image/*" } });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw new Error("Missing redirect location");
    current = trustedMediaUrl(new URL(location, current).href);
    if (!current) throw new Error("Unsafe media redirect blocked");
  }
  if (!response?.ok || !response.body) {
    await response?.body?.cancel().catch(() => {});
    throw new Error("Image request HTTP " + (response?.status || "failed"));
  }
  if (Number(response.headers.get("content-length")) > MAX_BYTES) {
    await response.body.cancel();
    throw new Error("Remote image exceeds 15 MB");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw new Error("Remote image exceeds 15 MB");
      chunks.push(Buffer.from(chunk));
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const bytes = Buffer.concat(chunks);
  const format = detectFormat(bytes);
  if (!format) throw new Error("Remote response is not a supported image");
  const thumb = await encodeWebp(bytes, format, true);
  await fs.mkdir(remoteDir, { recursive: true });
  const temp = path.join(remoteDir, randomUUID() + ".tmp");
  try {
    await fs.writeFile(temp, thumb, { flag: "wx" });
    await fs.rename(temp, file);
  } finally { await fs.unlink(temp).catch(() => {}); }
  return true;
}
module.exports = { trustedMediaUrl, remoteFilename, imageSources, addCachedThumbnails, cacheRemoteThumbnail, remoteDir };
