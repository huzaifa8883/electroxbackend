const crypto = require("crypto");
const axios = require("axios");
const pool = require("../config/db");
const { postToFacebook, postToInstagram } = require("./socialPost");

function verifyWooSignature(req) {
  const secret = process.env.WOOCOMMERCE_WEBHOOK_SECRET;
  if (!secret) return true;
  const signature = req.headers["x-wc-webhook-signature"];
  if (!signature) return false;
  const payload = JSON.stringify(req.body);
  const hash = crypto
    .createHmac("sha256", secret)
    .update(payload, "utf8")
    .digest("base64");
  try {
    return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(hash));
  } catch {
    return false;
  }
}

function stripHtml(html = "") {
  return String(html)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function mapWooCategories(wooCategories = []) {
  if (!Array.isArray(wooCategories) || wooCategories.length === 0) {
    return "Uncategorized";
  }
  const normalized = wooCategories.map((c) => ({
    original: (c.name || c.slug || "").trim(),
    lower: (c.name || c.slug || "").trim().toLowerCase(),
    parent: c.parent || 0,
  }));
  const sorted = [...normalized].sort((a, b) => b.parent - a.parent);

  const cableSubMap = {
    "ac cables": "AC Cables", "ac cable": "AC Cables",
    "dc cables": "DC Cables", "dc cable": "DC Cables",
    "power cables": "Power Cables", "power cable": "Power Cables",
    "mobile cables": "Mobile Cables", "mobile cable": "Mobile Cables",
    "display cables": "Display Cables", "display cable": "Display Cables",
    "network cables": "Network Cables", "network cable": "Network Cables",
    "usb cables": "USB Cables", "usb cable": "USB Cables",
    connectors: "Connectors", connector: "Connectors",
    others: "Others", other: "Others",
  };
  for (const item of sorted) {
    for (const [key, label] of Object.entries(cableSubMap)) {
      if (item.lower === key || item.lower.includes(key)) return `Cables > ${label}`;
    }
  }
  if (sorted.some((i) => i.lower.includes("cable"))) return "Cables > Others";

  const chargerSubMap = {
    "battery chargers": "Battery Chargers", "battery charger": "Battery Chargers",
    "laptop chargers": "Laptop Chargers", "laptop charger": "Laptop Chargers",
    "mobile chargers": "Mobile Chargers", "mobile charger": "Mobile Chargers",
    "wireless chargers": "Wireless Chargers", "wireless charger": "Wireless Chargers",
  };
  for (const item of sorted) {
    for (const [key, label] of Object.entries(chargerSubMap)) {
      if (item.lower === key || item.lower.includes(key)) return `Chargers > ${label}`;
    }
  }
  if (sorted.some((i) => i.lower.includes("charger") || i.lower.includes("charging"))) {
    return "Chargers > Battery Chargers";
  }

  if (
    sorted.some((i) =>
      ["computer", "networking", "network", "router", "switch", "lan", "wifi", "ethernet", "nic"].some(
        (k) => i.lower.includes(k)
      )
    )
  ) {
    const specific = sorted.find((i) =>
      ["router", "switch", "adapter", "card", "hub", "modem"].some((k) => i.lower.includes(k))
    );
    if (specific) return `Computer and Networking > ${specific.original}`;
    return "Computer and Networking";
  }

  return sorted[0]?.original || "Uncategorized";
}

function getMeta(wooProduct, keys) {
  const list = Array.isArray(wooProduct.meta_data) ? wooProduct.meta_data : [];
  for (const key of keys) {
    const hit = list.find((m) => m && m.key === key);
    if (hit != null && hit.value !== undefined && hit.value !== null && String(hit.value).trim() !== "") {
      return String(hit.value).trim();
    }
  }
  return "";
}

function extractTags(wooProduct) {
  if (!Array.isArray(wooProduct.tags) || !wooProduct.tags.length) return "";
  return wooProduct.tags
    .map((t) => (typeof t === "string" ? t : t.name || t.slug || ""))
    .map((s) => String(s).trim())
    .filter(Boolean)
    .join(", ");
}

/** Agar webhook incomplete ho to Woo REST se full product lao */
async function enrichFromWooApi(body) {
  const id = body?.id;
  if (!id) return body;

  const hasTags = Array.isArray(body.tags) && body.tags.length > 0;
  const hasWeight = body.weight !== undefined && body.weight !== null && String(body.weight).trim() !== "";
  const hasFocus = !!getMeta(body, [
    "rank_math_focus_keyword",
    "rank_math_focus_keyword_base",
    "_yoast_wpseo_focuskw",
    "_yoast_wpseo_focuskw_text_input",
    "focus_keyword",
  ]);

  // Already complete → no extra API call
  if (hasTags && hasWeight && hasFocus) return body;

  const base = (process.env.WC_STORE_URL || "").replace(/\/$/, "");
  const key = process.env.WC_CONSUMER_KEY;
  const secret = process.env.WC_CONSUMER_SECRET;
  if (!base || !key || !secret) {
    console.warn("[WooCommerce Webhook] Cannot enrich — WC API credentials missing");
    return body;
  }

  try {
    const { data } = await axios.get(`${base}/wp-json/wc/v3/products/${id}`, {
      auth: { username: key, password: secret },
      timeout: 20000,
    });
    console.log(
      `[WooCommerce Webhook] enriched from API id=${id} tags=${(data.tags || []).length} weight=${data.weight}`
    );
    // Webhook body pe API data merge (API wins for missing fields)
    return {
      ...body,
      ...data,
      // keep webhook images if API empty
      images:
        Array.isArray(data.images) && data.images.length
          ? data.images
          : body.images,
    };
  } catch (err) {
    console.warn("[WooCommerce Webhook] enrich failed:", err.response?.data || err.message);
    return body;
  }
}


/** Resolve inventory_box meta → boxes.id (only existing inventory boxes; no auto-create) */
async function resolveBoxIdFromMeta(wooProduct) {
  const boxNumber = getMeta(wooProduct, ["inventory_box", "_inventory_box"]);
  if (!boxNumber) return null;
  try {
    const { rows } = await pool.query(
      `SELECT id FROM boxes WHERE LOWER(TRIM(box_number)) = LOWER(TRIM($1)) LIMIT 1`,
      [boxNumber]
    );
    return rows[0]?.id || null;
  } catch (e) {
    console.warn("[WooCommerce Webhook] resolveBoxId:", e.message);
    return null;
  }
}

async function syncToDatabase(wooProduct) {
  const wooId = wooProduct.id ? Number(wooProduct.id) : null;
  const rawSku = wooProduct.sku && String(wooProduct.sku).trim();
  const sku = rawSku || (wooId ? `WC-${wooId}` : `WC-${Date.now()}`);

  const name = (wooProduct.name || "Untitled Product").trim();
  const category = mapWooCategories(wooProduct.categories || []);
  const stock = Number(wooProduct.stock_quantity) || 0;

  const regularPrice =
    Number(wooProduct.regular_price) || Number(wooProduct.price) || 0;
  const salePrice = Number(wooProduct.sale_price) || 0;
  const sellingPrice = salePrice > 0 ? salePrice : regularPrice;

  const costPrice =
    Number(getMeta(wooProduct, ["_cost_price", "cost_price", "_wc_cog_cost"])) || 0;

  const description = stripHtml(wooProduct.description || "");
  const shortDescription = stripHtml(wooProduct.short_description || "");
  const tags = extractTags(wooProduct);
  const focusKeyword = getMeta(wooProduct, [
    "rank_math_focus_keyword",
    "rank_math_focus_keyword_base",
    "_yoast_wpseo_focuskw",
    "_yoast_wpseo_focuskw_text_input",
    "focus_keyword",
  ]);
  const metaDescription =
    getMeta(wooProduct, [
      "rank_math_description",
      "_yoast_wpseo_metadesc",
      "meta_description",
    ]) || shortDescription.slice(0, 160);

  const weight = Number(wooProduct.weight) || 0;
  const boxId = await resolveBoxIdFromMeta(wooProduct);

  let images = [];
  if (Array.isArray(wooProduct.images) && wooProduct.images.length > 0) {
    images = wooProduct.images.map((img) => img.src || img.url).filter(Boolean);
  }
  const imageUrl = images[0] || null;

  // UPDATE by woo_product_id
  if (wooId) {
    try {
      const found = await pool.query(
        `SELECT id, facebook_post_id FROM products WHERE woo_product_id = $1 LIMIT 1`,
        [wooId]
      );
      if (found.rows.length) {
        const { rows } = await pool.query(
          `UPDATE products SET
             sku = COALESCE(products.sku, $1), name = $2, category = $3, stock = $4,
             selling_price = $5, regular_price = $6,
             cost_price = CASE WHEN $7 > 0 THEN $7 ELSE cost_price END,
             image_url = COALESCE($8, image_url),
             images = CASE WHEN $9::text[] IS NOT NULL AND array_length($9::text[], 1) > 0 THEN $9 ELSE images END,
             description = $10,
             short_description = $11,
             meta_description = $12,
             tags = $13,
             focus_keyword = $14,
             weight = $15,
             box_id = $16
           WHERE id = $17
           RETURNING *`,
          [
            sku, name, category, stock,
            sellingPrice, regularPrice, costPrice,
            imageUrl, images, description,
            shortDescription, metaDescription,
            tags, focusKeyword, weight,
            boxId,
            found.rows[0].id,
          ]
        );
        console.log(
          `[WooCommerce Webhook] ✅ UPDATED woo_id → id=${rows[0].id} sku=${rows[0].sku} tags="${tags}" weight=${weight} focus="${focusKeyword}"`
        );
        return rows[0];
      }
    } catch (e) {
      throw e;
    }
  }

  // UPDATE by SKU
  const bySku = await pool.query(
    `SELECT id, facebook_post_id, woo_product_id FROM products WHERE sku = $1 LIMIT 1`,
    [sku]
  );
  if (bySku.rows.length) {
    if (bySku.rows[0].woo_product_id && Number(bySku.rows[0].woo_product_id) !== wooId) {
      throw new Error("SKU is already linked to another Electrox product");
    }
    try {
      const { rows } = await pool.query(
        `UPDATE products SET
           name = $1, category = $2, stock = $3,
           selling_price = $4, regular_price = $5,
           cost_price = CASE WHEN $6 > 0 THEN $6 ELSE cost_price END,
           image_url = COALESCE($7, image_url),
           images = CASE WHEN $8::text[] IS NOT NULL AND array_length($8::text[], 1) > 0 THEN $8 ELSE images END,
           description = $9,
           short_description = $10,
           meta_description = $11,
           tags = $12,
           focus_keyword = $13,
           weight = $14,
           woo_product_id = COALESCE($15, woo_product_id),
           box_id = $16
         WHERE id = $17
         RETURNING *`,
        [
          name, category, stock,
          sellingPrice, regularPrice, costPrice,
          imageUrl, images, description,
          shortDescription, metaDescription,
          tags, focusKeyword, weight,
          wooId, boxId, bySku.rows[0].id,
        ]
      );
      console.log(
        `[WooCommerce Webhook] ✅ UPDATED sku → id=${rows[0].id} tags="${tags}" weight=${weight} focus="${focusKeyword}"`
      );
      return rows[0];
    } catch (e) {
      throw e;
    }
  }

  // INSERT
  try {
    const { rows } = await pool.query(
      `INSERT INTO products (
         sku, name, category, stock, selling_price, regular_price, cost_price,
         image_url, images, description, short_description, meta_description,
         tags, focus_keyword, weight, min_stock, woo_product_id, box_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,5,$16,$17)
       RETURNING *`,
      [
        sku, name, category, stock,
        sellingPrice, regularPrice, costPrice,
        imageUrl, images, description,
        shortDescription, metaDescription,
        tags, focusKeyword, weight, wooId, boxId,
      ]
    );
    console.log(
      `[WooCommerce Webhook] ✅ CREATED id=${rows[0].id} sku=${sku} tags="${tags}" weight=${weight} focus="${focusKeyword}"`
    );
    return rows[0];
  } catch (err) {
    if (err.code === "23505") {
      const { rows } = await pool.query(
        `UPDATE products SET name=$1, stock=$2, selling_price=$3 WHERE sku=$4 RETURNING *`,
        [name, stock, sellingPrice, sku]
      );
      return rows[0];
    }
    throw err;
  }
}

exports.handleWooCommerceProductWebhook = async (req, res) => {
  const body = req.body || {};
  const topic = String(
    req.headers["x-wc-webhook-topic"] ||
      req.headers["x-wc-webhook-event"] ||
      body.topic ||
      ""
  ).toLowerCase();

  console.log(
    `[WooCommerce Webhook] INCOMING topic=${topic || "unknown"} id=${body?.id} sku=${body?.sku} name=${body?.name}`
  );

  try {
    if (!verifyWooSignature(req)) {
      console.warn("[WooCommerce Webhook] Invalid signature – continuing anyway");
    }
  } catch (e) {
    console.warn("[WooCommerce Webhook] Signature check error:", e.message);
  }

  // The legacy endpoint imports Electrox only. Never interpret VoltBank IDs as Electrox IDs.
  function host(value) {
    try { return new URL(value).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
  }
  const source = host(req.headers["x-wc-webhook-source"]);
  const primaryHost = host(process.env.WC_STORE_URL || "https://electrox.pk");
  const vbHost = host(process.env.VB_STORE_URL || process.env.VOLTBANK_STORE_URL || "https://voltbank.pk");
  if (source && (source === vbHost || source !== primaryHost)) {
    return res.status(200).json({ success: true, message: "Non-Electrox webhook ignored" });
  }

  // A delayed website callback must not roll back an inventory SKU rename.
  if (!topic.includes("deleted") && !topic.includes("trashed") && body.id) {
    try {
      const { rows } = await pool.query("SELECT sku FROM products WHERE woo_product_id = $1", [body.id]);
      if (rows.length && String(body.sku || "").trim() !== String(rows[0].sku)) {
        return res.status(200).json({ success: true, message: "Inventory SKU authoritative; stale website event ignored" });
      }
    } catch (err) {
      return res.status(500).json({ success: false, error: "Unable to check inventory product link" });
    }
  }

  if (topic.includes("deleted") || topic.includes("trashed")) {
    try {
      const wooId = body.id;
      const rawSku = body.sku && String(body.sku).trim();
      let deletedRows = [];
      if (wooId) {
        try {
          const r = await pool.query(
            `DELETE FROM products WHERE woo_product_id = $1 RETURNING id, sku`,
            [wooId]
          );
          deletedRows = r.rows;
        } catch (_) {}
      }
      if (!deletedRows.length && rawSku) {
        const r = await pool.query(
          `DELETE FROM products WHERE sku = $1 RETURNING id, sku`,
          [rawSku]
        );
        deletedRows = r.rows;
      }
      if (!deletedRows.length && wooId) {
        const r2 = await pool.query(
          `DELETE FROM products WHERE sku = $1 OR sku = $2 RETURNING id, sku`,
          [`WC-${wooId}`, String(wooId)]
        );
        deletedRows = r2.rows;
      }
      return res.status(200).json({
        success: true,
        message: "deleted",
        deleted: deletedRows.length,
      });
    } catch (err) {
      return res.status(200).json({ success: false, error: err.message });
    }
  }

  if (!body || (!body.id && !body.sku && !body.name)) {
    return res.status(200).json({ success: true, message: "empty ignored" });
  }

  try {
    // Fill missing tags/weight/focus from Woo REST API
    const enriched = await enrichFromWooApi(body);
            const row = await syncToDatabase(enriched);

    const {
      postToFacebook,
      postToInstagram,
      updateFacebookPost,
    } = require("./socialPost");

    const forSocial = {
      ...enriched,
      id: row.id,
      facebook_post_id: row.facebook_post_id || null,
      name: enriched.name || row.name,
      permalink: enriched.permalink,
      images: enriched.images,
      image_url:
        (Array.isArray(enriched.images) &&
          enriched.images[0] &&
          (enriched.images[0].src || enriched.images[0].url)) ||
        row.image_url,
      selling_price: row.selling_price,
      regular_price: row.regular_price,
      sale_price: enriched.sale_price,
      price: enriched.price || row.selling_price,
      description: enriched.short_description || enriched.description,
    };

    // Website product: pehli dafa post (create YA update) agar abhi koi FB post nahi
    // Inventory product: pehle se facebook_post_id hota hai → yahan skip / sirf update
    if (row.facebook_post_id) {
      if (topic === "product.updated") {
        Promise.resolve(updateFacebookPost(forSocial)).catch(() => {});
        console.log("[Webhook] FB existing post update queued");
      } else {
        console.log("[Webhook] facebook_post_id already set — skip new post");
      }
    } else if (
      topic === "product.created" ||
      topic === "product.restored" ||
      topic === "product.updated"
    ) {
      // Pehli post — website se naya product
      Promise.allSettled([
        postToFacebook(forSocial),
        postToInstagram(forSocial),
      ]).catch(() => {});
      console.log(
        `[Webhook] FB NEW post queued (topic=${topic}, no facebook_post_id yet)`
      );
    } else {
      console.log(`[Webhook] topic=${topic} — social skipped`);
    }

    return res.status(200).json({
      success: true,
      message: "synced",
      product: {
        id: row.id,
        sku: row.sku,
        tags: row.tags,
        focus_keyword: row.focus_keyword,
        short_description: row.short_description,
        weight: row.weight,
        regular_price: row.regular_price,
        selling_price: row.selling_price,
      },
    });
  } catch (err) {
    console.error("[WooCommerce Webhook] Sync error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.webhookPing = async (req, res) => {
  res.status(200).json({
    ok: true,
    service: "electrox-inventory",
    time: new Date().toISOString(),
  });
};

