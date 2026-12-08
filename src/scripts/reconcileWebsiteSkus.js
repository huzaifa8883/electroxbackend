
/** Inventory -> both websites, SKU only. Dry run by default. Never create/delete products. */
require("dotenv").config();

const fs = require("fs");
const pool = require("../config/db");

const {
  wcClient,
  vbClient,
  isVoltBankCategory,
  marker,
  skuKey,
  validateLink,
  saveLink
} = require("../controllers/wooSync");

const nameKey = s =>
  String(s || "").trim().replace(/\s+/g, " ").toLowerCase();

const labels = {
  Electrox: "woo_product_id",
  VoltBank: "voltbank_product_id"
};

async function fetchAll(client, label) {
  const all = [];

  for (let page = 1; ; page++) {
    console.log(`[${label}] Fetching product page ${page}...`);

    const { data, headers } = await client.get("/products", {
      params: {
        page,
        per_page: 100,
        status: "any"
      }
    });

    if (!Array.isArray(data)) {
      throw new Error("Invalid website response");
    }

    all.push(...data);

    console.log(`[${label}] Fetched ${all.length} products so far`);

    const total = Number(headers?.["x-wp-totalpages"] || 0);

    if (total ? page >= total : data.length < 100) {
      return all;
    }
  }
}

function makePlan(inventory, remote, label) {
  const column = labels[label];
  const report = [];

  for (const p of inventory) {
    const base = {
      store: label,
      inventoryId: p.id,
      name: p.name,
      newSku: p.sku
    };

    const emit = (status, extra = {}) =>
      report.push({ ...base, status, ...extra });

    if (p.sync_to_website === false) {
      emit("disabled");
      continue;
    }

    if (
      !skuKey(p.sku) ||
      inventory.filter(
        x => skuKey(x.sku) === skuKey(p.sku)
      ).length !== 1
    ) {
      emit("conflict", {
        reason: "Blank or non-unique inventory SKU"
      });
      continue;
    }

    const linked = remote.filter(
      r => Number(r.id) === Number(p[column])
    );

    const tagged = remote.filter(
      r => marker(r) === String(p.id)
    );

    const sameSku = remote.filter(
      r => skuKey(r.sku) === skuKey(p.sku)
    );

    const sameName = remote.filter(
      r => nameKey(r.name) === nameKey(p.name)
    );

    const old = new Set(
      (p.sku_sync_history || [])
        .filter(
          s => !inventory.some(
            x => x.id !== p.id &&
            skuKey(x.sku) === skuKey(s)
          )
        )
        .map(skuKey)
    );

    const historic = remote.filter(
      r => old.has(skuKey(r.sku)) && skuKey(r.sku)
    );

    let match, method;

    if (p[column]) {
      if (linked.length !== 1) {
        emit("conflict", {
          reason: "Stored WooCommerce ID not found",
          websiteId: p[column]
        });
        continue;
      }

      [match] = linked;
      method = "stored-id";

    } else if (tagged.length) {
      if (tagged.length !== 1) {
        emit("conflict", {
          reason: "Multiple inventory ID markers"
        });
        continue;
      }

      [match] = tagged;
      method = "inventory-marker";

    } else if (historic.length) {
      if (historic.length !== 1) {
        emit("conflict", {
          reason: "Multiple historical SKU matches"
        });
        continue;
      }

      [match] = historic;
      method = "previous-sku";

    } else if (sameSku.length) {
      if (
        sameSku.length !== 1 ||
        nameKey(sameSku[0].name) !== nameKey(p.name) ||
        sameName.some(r => r.id !== sameSku[0].id)
      ) {
        emit("conflict", {
          reason: "SKU/name mismatch or potential duplicate website product"
        });
        continue;
      }

      [match] = sameSku;
      method = "same-sku";

    } else if (
      sameName.length === 1 &&
      nameKey(p.name) &&
      inventory.filter(
        x => nameKey(x.name) === nameKey(p.name)
      ).length === 1
    ) {
      [match] = sameName;
      method = "unique-name-review";

    } else {
      if (sameName.length) {
        emit("conflict", {
          reason: "Ambiguous product name"
        });
      } else if (
        label === "Electrox" ||
        isVoltBankCategory(p.category)
      ) {
        emit("missing", {
          reason: "No safe matching product"
        });
      }

      continue;
    }

    const extra = {
      websiteId: match.id,
      websiteName: match.name,
      oldSku: match.sku || "",
      method
    };

    if (
      (marker(match) && marker(match) !== String(p.id)) ||
      inventory.some(
        x => x.id !== p.id &&
        Number(x[column]) === Number(match.id)
      ) ||
      tagged.some(r => r.id !== match.id) ||
      sameSku.some(r => r.id !== match.id)
    ) {
      emit("conflict", {
        ...extra,
        reason: "Website ID or target SKU belongs to a different product"
      });
      continue;
    }

    if (
      inventory.some(
        x => x.id !== p.id &&
        skuKey(x.sku) &&
        skuKey(x.sku) === skuKey(match.sku)
      )
    ) {
      emit("conflict", {
        ...extra,
        reason: "Old website SKU belongs to another inventory product"
      });
      continue;
    }

    emit(
      method === "unique-name-review"
        ? "review"
        : String(match.sku || "") === String(p.sku)
        ? "matched"
        : "change",
      extra
    );
  }

  // No two inventory records may claim
  // the same WooCommerce product.

  const actionable = report.filter(
    r => ["matched", "change", "review"].includes(r.status)
  );

  for (const r of actionable) {
    if (
      actionable.filter(
        x => x.websiteId === r.websiteId
      ).length > 1
    ) {
      r.status = "conflict";
      r.reason = "Multiple inventory products claim this website ID";
    }
  }

  return report;
}

async function applyRow(client, row) {
  const { rows } = await pool.query(
    "SELECT * FROM products WHERE id = $1",
    [row.inventoryId]
  );

  const p = rows[0];

  if (
    !p ||
    p.sync_to_website === false ||
    String(p.sku) !== String(row.newSku) ||
    (
      p[labels[row.store]] &&
      Number(p[labels[row.store]]) !== Number(row.websiteId)
    )
  ) {
    throw new Error(
      "Inventory changed after plan; rerun dry run"
    );
  }

  const { data: remote } = await client.get(
    `/products/${row.websiteId}`
  );

  if (
    String(remote.sku || "") !== String(row.oldSku) ||
    nameKey(remote.name) !== nameKey(row.websiteName)
  ) {
    throw new Error(
      "Website changed after plan; rerun dry run"
    );
  }

  await validateLink(
    p,
    remote,
    labels[row.store]
  );

  const { data: collisions } = await client.get(
    "/products",
    {
      params: {
        sku: p.sku,
        per_page: 100,
        status: "any"
      }
    }
  );

  if (
    collisions.some(
      r => skuKey(r.sku) === skuKey(p.sku) &&
      Number(r.id) !== Number(remote.id)
    )
  ) {
    throw new Error(
      "Target SKU now belongs to another website product"
    );
  }

  await saveLink(p, row.store, remote.id);

  if (
    String(remote.sku || "") !== String(p.sku) ||
    marker(remote) !== String(p.id)
  ) {
    const { data } = await client.put(
      `/products/${remote.id}`,
      {
        sku: p.sku,
        meta_data: [
          {
            key: "electrox_inventory_product_id",
            value: String(p.id)
          }
        ]
      }
    );

    if (String(data.sku) !== String(p.sku)) {
      throw new Error(
        "WooCommerce did not confirm SKU"
      );
    }
  }
}

async function main() {
  const apply = process.argv.includes("--apply");

  const allowNames = process.argv.includes(
    "--allow-name-match"
  );

  const voltbankOnly = process.argv.includes(
    "--voltbank-only"
  );

  const clients = voltbankOnly
    ? {
        VoltBank: vbClient()
      }
    : {
        Electrox: wcClient(),
        VoltBank: vbClient()
      };

  console.log(
    `Starting ${apply ? "APPLY" : "DRY RUN"}: ${Object.keys(clients).join(", ")}`
  );

  for (const [label, client] of Object.entries(clients)) {
    if (!client) {
      throw new Error(
        `${label}: missing WooCommerce API credentials in backend .env`
      );
    }
  }

  const { rows } = await pool.query(
    "SELECT * FROM products ORDER BY id"
  );

  const plan = [];

  for (const [label, client] of Object.entries(clients)) {
    const remote = await fetchAll(client, label);

    console.log(
      `[${label}] Building match plan for ${rows.length} inventory products and ${remote.length} website products`
    );

    plan.push(
      ...makePlan(rows, remote, label)
    );
  }

  const reportPath = voltbankOnly
    ? (
        apply
          ? "voltbank-reconciliation-apply.json"
          : "voltbank-reconciliation-preview.json"
      )
    : (
        apply
          ? "sku-reconciliation-apply.json"
          : "sku-reconciliation-preview.json"
      );

  fs.writeFileSync(
    reportPath,
    JSON.stringify(plan, null, 2)
  );

  let errors = 0;
  let applied = 0;

  const total = plan.filter(
    r =>
      ["change", "matched"].includes(r.status) ||
      (allowNames && r.status === "review")
  ).length;

  let processed = 0;

  for (const row of plan) {
    if (
      ["change", "review", "conflict", "missing"]
        .includes(row.status)
    ) {
      console.log(
        `${row.store} #${row.inventoryId} ${row.status}: ${row.oldSku ?? "?"} -> ${row.newSku} ${row.reason || row.method || ""}`
      );
    }

    if (
      !apply ||
      !(
        ["change", "matched"].includes(row.status) ||
        (allowNames && row.status === "review")
      )
    ) {
      continue;
    }

    console.log(
      `[${++processed}/${total}] ${row.store} ${row.newSku}: applying/linking ID ${row.websiteId}`
    );

    try {
      await applyRow(clients[row.store], row);

      row.result = "applied";
      applied++;

      console.log(
        `[${processed}/${total}] ${row.store} ${row.newSku}: applied`
      );

    } catch (e) {
      row.result = "failed";
      row.error = e.response?.data?.message || e.message;

      errors++;

      console.error(
        row.store,
        row.inventoryId,
        row.error
      );
    }

    fs.writeFileSync(
      reportPath + ".tmp",
      JSON.stringify(plan, null, 2)
    );

    fs.renameSync(
      reportPath + ".tmp",
      reportPath
    );
  }

  fs.writeFileSync(
    reportPath,
    JSON.stringify(plan, null, 2)
  );

  console.log(
    "Report:",
    reportPath,
    "|",
    apply
      ? `Applied/linked ${applied}; failed ${errors}`
      : "DRY RUN - no writes",
    "| counts:",
    plan.reduce(
      (a, r) => (
        a[r.status] = (a[r.status] || 0) + 1,
        a
      ),
      {}
    )
  );

  if (
    errors ||
    plan.some(
      r =>
        r.status === "conflict" ||
        r.status === "missing" ||
        (r.status === "review" && !allowNames)
    )
  ) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main()
    .catch(e => {
      console.error(
        e.response?.data?.message || e.message
      );

      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

module.exports = {
  makePlan,
  applyRow
};
