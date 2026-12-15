-- 2NF: Remove partial dependencies on the composite key (org_id, order_ref, line_no).
-- Order-level columns (order_date, customer_*) depend only on (org_id, order_ref), not line_no.

CREATE TABLE IF NOT EXISTS staging.orders_2nf (
  org_id text NOT NULL,
  order_ref text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

CREATE TABLE IF NOT EXISTS staging.order_lines_2nf (
  org_id text NOT NULL,
  order_ref text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  product_name text NOT NULL,
  category_name text NOT NULL,
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, line_no),
  FOREIGN KEY (org_id, order_ref)
    REFERENCES staging.orders_2nf (org_id, order_ref)
    ON DELETE RESTRICT
);

INSERT INTO staging.orders_2nf (
  org_id, order_ref, order_date, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_ref)
  org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_ref, line_no
ON CONFLICT (org_id, order_ref) DO NOTHING;

INSERT INTO staging.order_lines_2nf (
  org_id, order_ref, line_no, product_name, category_name, unit_price, quantity
)
SELECT
  org_id, order_ref, line_no, product_name, category_name, unit_price, quantity
FROM staging.sales_1nf
ON CONFLICT (org_id, order_ref, line_no) DO NOTHING;
