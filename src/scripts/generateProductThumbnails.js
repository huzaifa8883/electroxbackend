// Run once on the existing backend server; safe to rerun. Uses ImageMagick.
// No database connection, no external downloads, no originals removed or changed.
const fs = require('node:fs/promises');
const { uploadDir, generateThumbnail, validImageFilename } = require('../controllers/productImageWebp');

async function main() {
  const entries = await fs.readdir(uploadDir, { withFileTypes: true });
  const files = entries.filter(entry => entry.isFile() && validImageFilename(entry.name));
  let created = 0, skipped = 0, failed = 0;
  console.log(`Found ${files.length} local images. Generating thumbnails one at a time…`);
  for (const [i, entry] of files.entries()) {
    try {
      if (await generateThumbnail(entry.name)) created++;
      else skipped++;
    } catch (err) {
      failed++;
      console.warn(`[WARN] ${entry.name}: ${err.message}`);
    }
    if ((i + 1) % 25 === 0 || i + 1 === files.length)
      console.log(`${i + 1}/${files.length}: ${created} created, ${skipped} up-to-date, ${failed} failed`);
  }
  console.log(`Done: ${created} created, ${skipped} up-to-date, ${failed} failed. Originals retained.`);
  if (failed) process.exitCode = 1;
}
main().catch(err => { console.error(err.message); process.exitCode = 1; });
