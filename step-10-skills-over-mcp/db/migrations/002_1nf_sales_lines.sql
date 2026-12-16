-- 1NF: Eliminate repeating groups (comma-separated products/categories) so every cell holds one atomic value.

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  org_id text NOT NULL,
  order_ref text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, line_no)
);

WITH split_lines AS (
  SELECT
    'demo-org'::text AS org_id,
    f.order_ref,
    f.order_date,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    trim(p.prod) AS product_name,
    CASE
      WHEN trim(p.prod) IN ('Steel Shelf') THEN 'Storage'
      WHEN trim(p.prod) IN ('Barcode Scanner', 'Receipt Printer') THEN 'Hardware'
      WHEN trim(p.prod) IN ('Packing Tape', 'Thermal Labels') THEN 'Packaging'
      ELSE trim(f.category_name)
    END AS category_name,
    CASE
      WHEN trim(p.prod) = 'Steel Shelf' THEN 120.00
      WHEN trim(p.prod) = 'Barcode Scanner' THEN 85.00
      WHEN trim(p.prod) = 'Packing Tape' THEN 6.00
      WHEN trim(p.prod) = 'Thermal Labels' THEN 14.50
      ELSE f.unit_price
    END AS unit_price,
    f.quantity,
    f.row_id,
    p.ord
  FROM staging.flat_sales f
  CROSS JOIN LATERAL unnest(string_to_array(f.product_name, ',')) WITH ORDINALITY AS p(prod, ord)
),
numbered AS (
  SELECT
    org_id,
    order_ref,
    row_number() OVER (PARTITION BY org_id, order_ref ORDER BY row_id, ord) AS line_no,
    order_date,
    customer_name,
    customer_email,
    customer_city,
    product_name,
    category_name,
    unit_price,
    quantity
  FROM split_lines
)
INSERT INTO staging.sales_1nf (
  org_id, order_ref, line_no, order_date, customer_name, customer_email,
  customer_city, product_name, category_name, unit_price, quantity
)
SELECT
  org_id, order_ref, line_no, order_date, customer_name, customer_email,
  customer_city, product_name, category_name, unit_price, quantity
FROM numbered
ON CONFLICT (org_id, order_ref, line_no) DO NOTHING;
