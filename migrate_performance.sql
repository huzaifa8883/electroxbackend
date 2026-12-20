-- Run with psql (outside a transaction) against the existing inventory database.
-- Additive indexes only: no stock, products, sales or images are modified.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_products_created_id ON products (created_at DESC, id DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_products_category_created_id ON products (category, created_at DESC, id DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sales_date ON sales (date DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sales_completed_date ON sales (date DESC) WHERE status = 'completed';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sale_items_sale_id ON sale_items (sale_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sale_items_product_id ON sale_items (product_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_ledger_created_at ON stock_ledger (created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_ledger_product_date ON stock_ledger (product_id, created_at DESC);
ANALYZE products;
ANALYZE sales;
ANALYZE sale_items;
ANALYZE stock_ledger;
