// Legacy callers still get the full array unless pagination is explicitly requested.
// Keep filters parameterized, and treat UI search text literally (including % and _).
function literalPattern(text) {
  return '%' + String(text).replace(/[\\%_]/g, '\\$&') + '%';
}
function buildProductListQuery(query) {
  const paged = query.page !== undefined || query.limit !== undefined;
  const mode = query.view === 'picker' ? 'picker' : query.view === 'catalog' ? 'catalog' : 'full';
  const { search, category, box_id, low_stock, stock_status } = query;
  const clauses = [], values = [];
  const add = (value) => { values.push(value); return '$' + values.length; };
  if (typeof search === 'string' && search.trim()) {
    const param = add(paged || mode !== 'full' ? literalPattern(search.trim()) : '%' + search + '%');
    const description = mode === 'catalog' ? ` OR p.description ILIKE ${param}` : '';
    clauses.push(`(p.name ILIKE ${param} OR p.sku ILIKE ${param} OR p.category ILIKE ${param} OR b.box_number ILIKE ${param}${description})`);
  }
  if (category) clauses.push(`p.category = ${add(category)}`);
  if (box_id === '__none__') clauses.push('p.box_id IS NULL');
  else if (box_id) clauses.push(`p.box_id = ${add(box_id)}`);
  if (low_stock === 'true') clauses.push('p.stock <= p.min_stock');
  if (stock_status === 'Out of Stock') clauses.push('p.stock <= 0');
  if (stock_status === 'Low Stock') clauses.push('p.stock > 0 AND p.stock <= p.min_stock');
  if (stock_status === 'In Stock') clauses.push('p.stock > 0 AND p.stock > p.min_stock');
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const from = `FROM products p LEFT JOIN boxes b ON b.id = p.box_id ${mode === 'full' ? 'LEFT JOIN suppliers s ON s.id = p.supplier_id' : ''}`;
  let select = 'p.*, s.name AS supplier_name, b.box_number';
  if (mode === 'picker') select = 'p.id, p.name, p.sku, p.category, p.stock, p.min_stock, p.selling_price, p.box_id, b.box_number';
  if (mode === 'catalog') select = `p.id, p.name, p.sku, p.category, p.stock, p.min_stock,
    p.cost_price, p.selling_price, p.box_id, b.box_number, p.image_url, p.images,
    LEFT(p.description, 280) AS description`;
  const boundedInt = (v, fallback, max) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback;
  };
  const page = boundedInt(query.page, 1, 1000000);
  const limit = boundedInt(query.limit, 24, 100);
  const countValues = values.slice();
  const countSql = `SELECT COUNT(*)::int AS total ${from} ${where}`;
  let sql = `SELECT ${select} ${from} ${where} ORDER BY p.created_at DESC, p.id DESC`;
  if (paged) sql += ` LIMIT ${add(limit)} OFFSET ${add((page - 1) * limit)}`;
  return { sql, values, countSql, countValues, page, limit, paged };
}
module.exports = { buildProductListQuery, literalPattern };
