/**
 * Push inventory product → WooCommerce (Electrox + optional VoltBank).
 * On image upload errors: retain product sync and report partial failure.
 */
const axios = require("axios");
const pool = require("../config/db");

const VOLTBANK_CAT_KEYWORDS = [
  "solar",
  "batter",
  "charger",
  "power supply",
  "power-supply",
  "power supplies",
  "cable",
];

const ALLOWED_IMAGE_EXT = /\.(jpe?g|png|gif|webp)(\?.*)?$/i;

function isVoltBankCategory(category) {
  if (!category) return false;
  const n = String(category).toLowerCase();
  return VOLTBANK_CAT_KEYWORDS.some((k) => n.includes(k));
}

function makeWcClient(base, key, secret) {
  base = (base || "").replace(/\/$/, "");
  if (!base || !key || !secret) return null;
  return axios.create({
    baseURL: `${base}/wp-json/wc/v3`,
    auth: { username: key, password: secret },
    timeout: 45000,
  });
}

function wcClient() {
  return makeWcClient(
    process.env.WC_STORE_URL,
    process.env.WC_CONSUMER_KEY,
    process.env.WC_CONSUMER_SECRET
  );
}

function vbClient() {
  return makeWcClient(
    process.env.VB_STORE_URL || process.env.VOLTBANK_STORE_URL,
    process.env.VB_CONSUMER_KEY || process.env.VOLTBANK_CONSUMER_KEY,
    process.env.VB_CONSUMER_SECRET || process.env.VOLTBANK_CONSUMER_SECRET
  );
}

function normalizeCategoryName(categoryName) {
  if (!categoryName) return categoryName;
  let s = String(categoryName).trim();
  s = s.replace(/^Power Supplies$/i, "Power Supply");
  s = s.replace(/^Power Supplies\s*>/i, "Power Supply >");
  return s;
}

async function findCategoryId(client, categoryName) {
  if (!categoryName) return null;
  categoryName = normalizeCategoryName(categoryName);
  const parts = String(categoryName)
    .split(">")
    .map((s) => s.trim())
    .filter(Boolean);
  let parentId = 0;
  let lastId = null;

  for (const part of parts) {
    try {
      const { data } = await client.get("/products/categories", {
        params: { search: part, per_page: 50 },
      });
      let match = (data || []).find(
        (c) =>
          c.name.toLowerCase() === part.toLowerCase() &&
          (parentId === 0 || c.parent === parentId)
      );
      if (!match) {
        match = (data || []).find((c) => c.name.toLowerCase() === part.toLowerCase());
      }
      if (!match) {
        const { data: created } = await client.post("/products/categories", {
          name: part,
          parent: parentId || 0,
        });
        match = created;
      }
      if (match) {
        lastId = match.id;
        parentId = match.id;
      }
    } catch (err) {
      console.error("[WooSync] category resolve failed:", part, err.message);
    }
  }
  return lastId;
}

async function resolveTags(client, tagsStr) {
  if (!tagsStr || !String(tagsStr).trim()) return [];
  const names = String(tagsStr)
    .split(/[,|]/)
    .map((t) => t.trim())
    .filter(Boolean);
  const out = [];
  for (const name of names) {
    try {
      const { data } = await client.get("/products/tags", {
        params: { search: name, per_page: 50 },
      });
      let tag = (data || []).find((t) => t.name.toLowerCase() === name.toLowerCase());
      if (!tag) {
        const { data: created } = await client.post("/products/tags", { name });
        tag = created;
      }
      if (tag && tag.id) out.push({ id: tag.id });
    } catch (err) {
      console.error("[WooSync] tag resolve failed:", name, err.response?.data || err.message);
    }
  }
  return out;
}

async function getBoxNumber(boxId) {
  if (!boxId) return "";
  try {
    const { rows } = await pool.query(`SELECT box_number FROM boxes WHERE id = $1`, [boxId]);
    return rows[0]?.box_number || "";
  } catch {
    return "";
  }
}

function isAllowedImageUrl(url) {
  if (!url || typeof url !== "string") return false;
  const u = url.trim();
  if (!/^https?:\/\//i.test(u)) return false;
  // strip query for ext check, but allow CDN urls with query
  const path = u.split("?")[0];
  if (ALLOWED_IMAGE_EXT.test(path)) return true;
  // some stores serve /uploads/... without clear ext in rare cases — still try common image hosts
  if (/\/uploads\/.*\.(jpe?g|png|gif|webp)/i.test(u)) return true;
  return false;
}

// Same regular/sale pricing rules as the existing inventory sync.
function pricePayload(product) {
  const regular = Number(product.regular_price) || Number(product.selling_price) || 0;
  const sale = Number(product.selling_price) || 0;
  return { regular_price: String(regular), sale_price: sale > 0 && regular > 0 && sale < regular ? String(sale) : "" };
}

function samePrice(a, b) {
  return String(a ?? "") === "" || String(b ?? "") === ""
    ? String(a ?? "") === String(b ?? "")
    : Number(a) === Number(b);
}

async function buildPayload(client, product, { includeImages = true } = {}) {
  // Inventory uploads are served by the backend, not the WooCommerce store.
  const configuredBase = String(process.env.PUBLIC_API_URL || "https://electroxbackend.work.gd").trim();
  const publicBase = configuredBase.replace(/\/+$/, "").replace(/\/api$/i, "");
  const boxNumber = await getBoxNumber(product.box_id);

  let rawImages = product.images;
  if (typeof rawImages === "string") {
    try { rawImages = JSON.parse(rawImages); }
    catch { rawImages = rawImages.split(","); }
  }
  if (!Array.isArray(rawImages)) rawImages = [];
  const all = rawImages.map((x) => (typeof x === "string" ? x : x?.src || x?.url)).filter(Boolean);
  if (product.image_url && !all.includes(product.image_url)) all.unshift(product.image_url);

  function toAbsoluteImageUrl(src) {
    const url = String(src || "").trim();
    if (!url) return null;
    if (/^https?:\/\//i.test(url)) return url;
    if (url.startsWith("//")) return "https:" + url;
    const localPath = url.startsWith("/") ? url : "/" + url;
    if (!localPath.startsWith("/uploads/")) return null;
    return publicBase + localPath;
  }

  const images = [];
  if (includeImages) {
    for (const src of [...new Set(all)].slice(0, 7)) {
      const url = toAbsoluteImageUrl(src);
      if (url && isAllowedImageUrl(url)) {
        images.push({ src: url });
      } else {
        console.warn(`[WooSync] SKU ${product.sku}: invalid image URL: ${String(src).slice(0, 200)}`);
      }
    }
  }

  const categoryId = await findCategoryId(client, product.category);
  const tags = await resolveTags(client, product.tags);

  const focus = (product.focus_keyword || "").trim();
  const metaDesc = (product.meta_description || "").trim();
  const shortDesc = (product.short_description || product.meta_description || "").trim();

  const meta_data = [
    { key: "electrox_inventory_product_id", value: String(product.id) },
    { key: "_cost_price", value: String(product.cost_price ?? "0") },
    { key: "cost_price", value: String(product.cost_price ?? "0") },
    { key: "_inventory_box", value: boxNumber || "" },
    { key: "inventory_box", value: boxNumber || "" },
    { key: "rank_math_description", value: metaDesc },
    { key: "rank_math_focus_keyword", value: focus },
    { key: "rank_math_focus_keyword_base", value: focus },
    { key: "_yoast_wpseo_metadesc", value: metaDesc },
    { key: "_yoast_wpseo_focuskw", value: focus },
    { key: "_yoast_wpseo_focuskw_text_input", value: focus },
  ];

  const payload = {
    name: product.name,
    sku: product.sku,
    type: "simple",
    ...pricePayload(product),
    description: product.description || "",
    short_description: shortDesc,
    manage_stock: true,
    stock_quantity: Number(product.stock) || 0,
    weight: product.weight != null && product.weight !== "" ? String(product.weight) : "",
    status: "publish",
    meta_data,
  };

  if (images.length) payload.images = images;
  if (categoryId) payload.categories = [{ id: categoryId }];
  if (tags.length) payload.tags = tags;

  return payload;
}

function isImageUploadError(err) {
  const data = err.response?.data;
  const code = data?.code || data?.data?.code || "";
  const msg = String(data?.message || err.message || "").toLowerCase();
  return (
    code === "woocommerce_product_image_upload_error" ||
    msg.includes("invalid image") ||
    msg.includes("not allowed to upload") ||
    msg.includes("file type") ||
    msg.includes("error getting remote image") ||
    msg.includes("error uploading image")
  );
}

// One independent immutable WooCommerce ID per store. Never use Electrox IDs on VoltBank.
const STORE_COLUMNS = { Electrox: "woo_product_id", VoltBank: "voltbank_product_id" };
const marker = (p) => String((p.meta_data || []).find(m => m.key === "electrox_inventory_product_id")?.value || "");
const nameKey = (name) => String(name || "").trim().replace(/\s+/g, " ").toLowerCase();
const skuKey = (sku) => String(sku || "").trim().toLowerCase();

async function exactSku(client, sku) {
  if (!sku) return null;
  const { data } = await client.get("/products", { params: { sku, per_page: 100, status: "any" } });
  const matches = data.filter(p => skuKey(p.sku) === skuKey(sku));
  if (matches.length > 1) throw new Error(`Ambiguous website SKU ${sku}`);
  return matches[0] || null;
}

async function validateLink(product, remote, column) {
  if (marker(remote) && marker(remote) !== String(product.id)) {
    throw new Error(`Website product ${remote.id} belongs to another inventory product`);
  }
  const { rows } = await pool.query(`SELECT id FROM products WHERE ${column} = $1 AND id <> $2`, [remote.id, product.id]);
  if (rows.length) throw new Error(`Website product ${remote.id} already linked to another inventory product`);
}

async function resolveRemote(client, product, label) {
  const column = STORE_COLUMNS[label];
  const id = product[column];
  const desired = await exactSku(client, product.sku);
  let remote = null;
  if (id) {
    // A stale ID is not permission to create a new product or relink a different one.
    const { data } = await client.get(`/products/${id}`);
    remote = data;
  } else {
    const previous = [...new Set(product.sku_sync_history || [])].filter(s => skuKey(s) && skuKey(s) !== skuKey(product.sku));
    for (const oldSku of previous) {
      const { rows } = await pool.query("SELECT id FROM products WHERE LOWER(TRIM(sku)) = $1 AND id <> $2", [skuKey(oldSku), product.id]);
      if (rows.length) continue; // old SKU has been reused; do not steal another product
      const old = await exactSku(client, oldSku);
      if (old && remote && old.id !== remote.id) throw new Error("Multiple historical SKU matches; manual review required");
      if (old) remote = old;
    }
    if (!remote && desired) {
      if (marker(desired) !== String(product.id) && nameKey(desired.name) !== nameKey(product.name)) {
        throw new Error(`Unlinked website SKU ${product.sku} has a different product name; reconcile first`);
      }
      remote = desired;
    }
  }
  if (remote && desired && Number(remote.id) !== Number(desired.id)) {
    throw new Error(`SKU ${product.sku} already exists on different website product ${desired.id}; review duplicate`);
  }
  if (remote) await validateLink(product, remote, column);
  return remote;
}

async function saveLink(product, label, id) {
  await pool.query(`UPDATE products SET ${STORE_COLUMNS[label]} = $1 WHERE id = $2`, [id, product.id]);
}

async function syncToClient(client, product, label, allowCreate) {
  const remote = await resolveRemote(client, product, label);
  if (!remote && (!allowCreate || (product.sku_sync_history || []).length)) {
    throw new Error("No safe existing product match; run SKU reconciliation before retrying");
  }
  if (remote) {
    // Save the link BEFORE the write so inbound webhook events cannot recreate the old SKU.
    await saveLink(product, label, remote.id);
    if (label === "VoltBank") {
      // Save SKU and prices before any category, tag or image uploads.
      // A failure in optional product details must not block the price update.
      const prices = pricePayload(product);
      const skuChanged = String(remote.sku || "") !== String(product.sku);
      const priceChanged = !samePrice(remote.regular_price, prices.regular_price) ||
        !samePrice(remote.sale_price, prices.sale_price);
      if (skuChanged || priceChanged) {
        const { data } = await client.put(`/products/${remote.id}`, {
          sku: product.sku,
          ...prices,
          meta_data: [{ key: "electrox_inventory_product_id", value: String(product.id) }],
        });
        if (String(data.sku) !== String(product.sku) ||
            !samePrice(data.regular_price, prices.regular_price) ||
            !samePrice(data.sale_price, prices.sale_price)) {
          throw new Error("WooCommerce did not confirm VoltBank SKU/prices");
        }
        console.log(`[WooSync:VoltBank] SKU/price confirmed id=${remote.id} sku=${product.sku} regular=${prices.regular_price} sale=${prices.sale_price || "none"}`);
      }
    } else if (String(remote.sku || "") !== String(product.sku)) {
      const { data } = await client.put(`/products/${remote.id}`, {
        sku: product.sku,
        meta_data: [{ key: "electrox_inventory_product_id", value: String(product.id) }],
      });
      if (String(data.sku) !== String(product.sku)) throw new Error("WooCommerce did not save the requested SKU");
      console.log(`[WooSync:${label}] SKU updated on id=${remote.id}: ${remote.sku} -> ${product.sku}`);
    }
  }
  // Existing non-SKU product sync is retained. SKU changes above are not blocked by image/SEO errors.
  let payload = await buildPayload(client, product, { includeImages: true });
  const write = async () => remote
    ? client.put(`/products/${remote.id}`, payload)
    : client.post("/products", payload);
  let result;
  let imageFailure = null;
  const expectedImages = payload.images?.length || 0;
  if (expectedImages) {
    console.log(`[WooSync:${label}] SKU ${product.sku}: sending ${expectedImages} image(s)`, payload.images.map(x => x.src));
  } else if (product.image_url || (Array.isArray(product.images) && product.images.length)) {
    imageFailure = "No valid public image URL could be built";
    console.error(`[WooSync:${label}] SKU ${product.sku}: ${imageFailure}`);
  }
  try {
    ({ data: result } = await write());
  } catch (err) {
    if (!isImageUploadError(err) || !payload.images?.length) throw err;
    imageFailure = err.response?.data?.message || err.message;
    console.error(`[WooSync:${label}] SKU ${product.sku}: WooCommerce image rejected: ${imageFailure}`);
    // Preserve the stock/price/SKU sync; do not clear any existing remote images.
    delete payload.images;
    ({ data: result } = await write());
  }
  if (!result?.id || String(result.sku) !== String(product.sku)) throw new Error("WooCommerce response did not confirm SKU");
  await saveLink(product, label, result.id);
  if (!imageFailure && expectedImages && (!Array.isArray(result.images) || result.images.length < expectedImages)) {
    imageFailure = `WooCommerce returned ${result.images?.length || 0} of ${expectedImages} requested images`;
  }
  if (imageFailure) throw new Error(`Product saved (Woo ID ${result.id}), but image sync incomplete: ${imageFailure}`);
  return result;
}

// Serialize syncs for the same inventory product in this Node process, re-reading current SKU/IDs.
const pending = new Map();
function syncProductToWoo(product) {
  const key = String(product.id);
  const previous = pending.get(key) || Promise.resolve();
  const job = previous.catch(() => {}).then(async () => {
    const { rows } = await pool.query("SELECT * FROM products WHERE id = $1", [product.id]);
    if (!rows.length) return null;
    const current = rows[0];
    if (current.sync_to_website === false) return null;
    const allowCreate = product._allowCreate !== false;
    let primaryResult = null;
    const errors = [];
    await Promise.all([["Electrox", wcClient()], ["VoltBank", vbClient()]].map(async ([label, client]) => {
      if (label === "VoltBank" && !current.voltbank_product_id && !isVoltBankCategory(current.category)) {
        console.log(`[WooSync:VoltBank] Skipped ${current.sku}: no VoltBank ID and category is not eligible (${current.category || "none"})`);
        return;
      }
      try {
        if (!client) throw new Error("WooCommerce credentials missing");
        const result = await syncToClient(client, current, label, allowCreate);
        if (label === "Electrox") primaryResult = result;
        else console.log(`[WooSync:VoltBank] Full product sync completed id=${result.id} sku=${current.sku}`);
      } catch (err) {
        const message = err.response?.data?.message || err.message;
        console.error(`[WooSync:${label}] ${current.sku}: ${message}`);
        errors.push(`${label}: ${message}`);
      }
    }));
    if (errors.length) throw new Error(errors.join("; "));
    return primaryResult;
  });
  pending.set(key, job);
  const clear = () => { if (pending.get(key) === job) pending.delete(key); };
  job.then(clear, clear);
  return job;
}

module.exports = { syncProductToWoo, wcClient, vbClient, isVoltBankCategory, marker, skuKey, validateLink, saveLink, resolveRemote };
