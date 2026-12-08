BEGIN;
ALTER TABLE products ADD COLUMN IF NOT EXISTS woo_product_id INTEGER;
ALTER TABLE products ADD COLUMN IF NOT EXISTS voltbank_product_id INTEGER;
ALTER TABLE products ADD COLUMN IF NOT EXISTS sku_sync_history TEXT[] NOT NULL DEFAULT '{}';
CREATE UNIQUE INDEX IF NOT EXISTS idx_products_woo_product_id ON products(woo_product_id) WHERE woo_product_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_products_voltbank_product_id ON products(voltbank_product_id) WHERE voltbank_product_id IS NOT NULL;
COMMIT;
