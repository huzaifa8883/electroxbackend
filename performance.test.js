const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { buildProductListQuery, literalPattern } = require("./src/controllers/productListQuery");
const image = require("./src/controllers/productImageWebp");
const remote = require("./src/controllers/remoteProductThumbnails");

test("legacy catalogue remains a full array query, without pagination", () => {
  const q = buildProductListQuery({});
  assert.equal(q.paged, false);
  assert.match(q.sql, /SELECT p\.\*/);
  assert.doesNotMatch(q.sql, /LIMIT/);
});
test("page filter query uses stable ordering and literal parameterized search", () => {
  const q = buildProductListQuery({view:"catalog",page:"2",limit:"24",search:"10%_\\",category:"Cables",box_id:"__none__",stock_status:"Low Stock"});
  assert.deepEqual(q.values,[literalPattern("10%_\\"),"Cables",24,24]);
  assert.equal(q.values[0], "%10\\%\\_\\\\%");
  assert.deepEqual(q.countValues,q.values.slice(0,-2));
  assert.match(q.sql,/p\.description ILIKE \$1/);
  assert.match(q.sql,/LEFT\(p\.description, 280\)/);
  assert.match(q.sql,/p\.box_id IS NULL/);
  assert.match(q.sql,/p\.stock > 0 AND p\.stock <= p\.min_stock/);
  assert.match(q.sql,/ORDER BY p\.created_at DESC, p\.id DESC LIMIT \$3 OFFSET \$4/);
  assert.doesNotMatch(q.countSql,/LIMIT|OFFSET/);
});
test("picker projection excludes photos/descriptions but maintains all products", () => {
  const q = buildProductListQuery({view:"picker"});
  assert.doesNotMatch(q.sql,/p\.\*|p\.image|description|LIMIT/);
  assert.match(q.sql,/p\.selling_price/);
  assert.equal(q.paged,false);
});
test("pagination bounds and stock filters", () => {
  assert.equal(buildProductListQuery({page:-1,limit:100000}).limit,100);
  assert.equal(buildProductListQuery({page:-1,limit:100000}).page,1);
  assert.match(buildProductListQuery({page:1,stock_status:"Out of Stock"}).sql,/p\.stock <= 0/);
  assert.match(buildProductListQuery({page:1,stock_status:"In Stock"}).sql,/p\.stock > p\.min_stock/);
});
test("remote image cache accepts only known HTTPS media folders, hashes deterministically", () => {
  assert.equal(remote.trustedMediaUrl("http://electrox.pk/wp-content/uploads/test.jpg"),"https://electrox.pk/wp-content/uploads/test.jpg");
  assert.equal(remote.remoteFilename("http://electrox.pk/wp-content/uploads/test.jpg"),remote.remoteFilename("https://electrox.pk/wp-content/uploads/test.jpg"));
  for(const url of ["https://evil.invalid/wp-content/uploads/x.jpg","https://electrox.pk/admin/x.jpg","https://electrox.pk.evil.invalid/wp-content/uploads/x.jpg","https://user:pass@electrox.pk/wp-content/uploads/x.jpg","https://electrox.pk:8080/wp-content/uploads/x.png","file:///etc/passwd"]) assert.equal(remote.trustedMediaUrl(url),null);
  assert.equal(image.validImageFilename("../private.jpg"),false);
  assert.equal(image.validImageFilename("some\\private.jpg"),false);
  assert.equal(image.validImageFilename("photo 1.jpeg"),true);
});
test("cached thumbnail references only exist for generated store media", async () => {
  const url = "https://electrox.pk/wp-content/uploads/test-" + randomUUID() + ".jpg";
  const dest = path.join(remote.remoteDir,remote.remoteFilename(url));
  try {
    const rows=[{id:1,image_url:url,images:[url]}];
    assert.deepEqual(await remote.addCachedThumbnails(rows),rows);
    await fs.mkdir(remote.remoteDir,{recursive:true});
    await fs.writeFile(dest,Buffer.from("test"));
    const [p]=await remote.addCachedThumbnails(rows);
    assert.equal(p.thumbnail_urls[url],"/uploads/remote-thumbnails/"+remote.remoteFilename(url));
    assert.equal(p.image_url,url);
  } finally { await fs.unlink(dest).catch(()=>{}); }
});
test("ImageMagick generates actual WebP thumbnail without changing original", async t => {
  try { execFileSync("convert",["-version"],{stdio:"ignore"}); } catch { t.skip("ImageMagick unavailable"); return; }
  const name = "test-" + randomUUID() + ".png";
  const source = path.join(image.uploadDir,name);
  const dest = path.join(image.thumbnailDir,name+".webp");
  await fs.mkdir(image.uploadDir,{recursive:true});
  try {
    const png=execFileSync("convert",["-size","1000x800","xc:blue","PNG:-"]);
    await fs.writeFile(source,png);
    assert.equal(await image.generateThumbnail(name),true);
    const result=await fs.readFile(dest);
    assert.equal(image.detectFormat(result),"WEBP");
    assert.equal(execFileSync("identify",["-format","%wx%h",dest]).toString(),"480x384");
    assert.deepEqual(await fs.readFile(source),png);
    assert.equal(await image.generateThumbnail(name),false);
  } finally { await fs.unlink(source).catch(()=>{}); await fs.unlink(dest).catch(()=>{}); }
});
