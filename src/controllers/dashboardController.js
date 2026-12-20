const pool = require("../config/db");
const reportDays = (req) => [7,14,30].includes(Number(req.query.days)) ? Number(req.query.days) : 0;


// GET /api/dashboard/stats
exports.getStats = async (req, res) => {
  try {
    const [productsCount, lowStock, todaySales, totalRevenue] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS count FROM products`),
      pool.query(`SELECT COUNT(*)::int AS count FROM products WHERE stock <= min_stock`),
      pool.query(`SELECT COALESCE(SUM(total),0)::numeric AS total, COUNT(*)::int AS count
                  FROM sales WHERE date >= CURRENT_DATE AND date < CURRENT_DATE + INTERVAL '1 day' AND status = 'completed'`),
      pool.query(`SELECT COALESCE(SUM(total),0)::numeric AS total, COALESCE(SUM(profit),0)::numeric AS profit
                  FROM sales WHERE status = 'completed' AND ($1::int = 0 OR date >= CURRENT_DATE - ($1::int - 1))`, [reportDays(req)]),
    ]);

    res.json({
      total_products: productsCount.rows[0].count,
      low_stock_count: lowStock.rows[0].count,
      today_sales_total: todaySales.rows[0].total,
      today_sales_count: todaySales.rows[0].count,
      total_revenue: totalRevenue.rows[0].total,
      total_profit: totalRevenue.rows[0].profit,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch stats" });
  }
};

// GET /api/dashboard/top-sellers?limit=5
exports.getTopSellers = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 5;
    const { rows } = await pool.query(
      `SELECT p.id, p.name, p.sku, SUM(si.quantity)::int AS units_sold,
              SUM(si.line_total)::numeric AS revenue
       FROM sale_items si
       JOIN products p ON p.id = si.product_id
       JOIN sales s ON s.id = si.sale_id
       WHERE s.status = 'completed' AND ($2::int = 0 OR s.date >= CURRENT_DATE - ($2::int - 1))
       GROUP BY p.id
       ORDER BY units_sold DESC
       LIMIT $1`,
      [limit, reportDays(req)]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch top sellers" });
  }
};

// GET /api/dashboard/low-stock
exports.getLowStock = async (req, res) => {
  try {
    const summary = req.query.limit !== undefined;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 6, 1), 100);
    const { rows } = await pool.query(
      `SELECT ${summary ? "p.id, p.name, p.sku, p.stock" : "p.*"}, b.box_number FROM products p
       LEFT JOIN boxes b ON b.id = p.box_id
       WHERE p.stock <= p.min_stock
       ORDER BY p.stock ASC, p.id ASC${summary ? " LIMIT $1" : ""}`,
      summary ? [limit] : []
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch low stock items" });
  }
};

// GET /api/dashboard/revenue-graph?days=14
exports.getRevenueGraph = async (req, res) => {
  try {
    const days = req.query.days === undefined ? 14 : reportDays(req);
    const { rows } = await pool.query(
      `SELECT date_trunc('day', date)::date AS day,
              COALESCE(SUM(total),0)::numeric AS revenue,
              COALESCE(SUM(profit),0)::numeric AS profit
       FROM sales
       WHERE ($1::int = 0 OR date >= CURRENT_DATE - ($1::int - 1))
         AND status = 'completed'
       GROUP BY day
       ORDER BY day ASC`,
      [days]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch revenue graph" });
  }
};

// GET /api/reports/inventory-value — current stock, not historical sales.
exports.getInventoryValue = async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT CASE
               WHEN LOWER(TRIM(SPLIT_PART(category, '>', 1))) IN ('chargers', 'battery chargers', 'laptop chargers', 'mobile chargers', 'wireless chargers') THEN 'Chargers'
               WHEN LOWER(TRIM(SPLIT_PART(category, '>', 1))) IN ('cables', 'ac cables', 'dc cables', 'power cables', 'mobile cables', 'display cables', 'network cables', 'usb cables', 'connectors', 'others') THEN 'Cables'
               WHEN LOWER(TRIM(SPLIT_PART(category, '>', 1))) IN ('sensor', 'sensors') THEN 'Sensors'
               ELSE COALESCE(NULLIF(TRIM(SPLIT_PART(category, '>', 1)), ''), 'Uncategorized')
             END AS category,
             COUNT(*)::int AS product_count,
             COALESCE(SUM(stock), 0)::bigint AS units,
             COALESCE(SUM(stock * cost_price), 0) AS purchase_value,
             COALESCE(SUM(stock * selling_price), 0) AS sale_value,
             COALESCE(SUM(stock * (selling_price - cost_price)), 0) AS potential_profit
      FROM products
      WHERE ($1::int = 0 OR created_at >= CURRENT_DATE - ($1::int - 1))
      GROUP BY 1
      ORDER BY purchase_value DESC, category ASC
    `, [reportDays(req)]);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch inventory valuation" });
  }
};



