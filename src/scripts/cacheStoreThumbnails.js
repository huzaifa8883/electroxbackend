// Optional: make existing ElectroX/VoltBank website photos fast in the inventory.
// Read-only DB, only public known media URLs, one download/conversion at a time.
require("dotenv").config();
const pool = require("../config/db");
const { trustedMediaUrl, imageSources, cacheRemoteThumbnail } = require("../controllers/remoteProductThumbnails");
async function main() {
  const refresh = process.argv.includes("--refresh");
  const { rows } = await pool.query("SELECT image_url, images FROM products");
  // Cover photos first. Use --all-images if gallery thumbnails are also desired.
  const covers = rows.map(p => {
    const gallery = Array.isArray(p.images) ? p.images.filter(Boolean) : [];
    return p.image_url && !gallery.includes(p.image_url) ? p.image_url : gallery[0] || p.image_url;
  });
  const sources = process.argv.includes("--all-images") ? [...covers, ...rows.flatMap(imageSources)] : covers;
  const urls = [...new Set(sources.map(trustedMediaUrl).filter(Boolean))];
  console.log(`Caching ${urls.length} unique approved store image URLs. No product records are changed.`);
  let created = 0, skipped = 0, failed = 0;
  for (const [i, url] of urls.entries()) {
    try { if (await cacheRemoteThumbnail(url, refresh)) created++; else skipped++; }
    catch (err) { failed++; console.warn(`[WARN] ${url}: ${err.message}`); }
    if ((i + 1) % 25 === 0 || i + 1 === urls.length) console.log(`${i + 1}/${urls.length}: ${created} cached, ${skipped} fresh, ${failed} failed`);
  }
  console.log(`Done: ${created} cached, ${skipped} fresh, ${failed} failed. Original URLs retained.`);
  if (failed) process.exitCode = 1;
}
main().catch(err => { console.error(err.message); process.exitCode = 1; }).finally(() => pool.end());
