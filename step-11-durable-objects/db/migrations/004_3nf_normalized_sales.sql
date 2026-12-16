-- 3NF: Remove transitive dependencies (customer_* -> customers, category_name -> categories, product_* -> products).
-- Keep unit_price on order_items as a deliberate copy on purpose (sale price at time of order).
-- Every table carries org_id in its primary key and every foreign key.

CREATE TABLE IF NOT EXISTS public.customers (
  org_id text NOT NULL,
  customer_id text NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  email text NOT NULL CHECK (position('@' in email) > 1),
  city text NOT NULL CHECK (length(trim(city)) > 0),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS public.categories (
  org_id text NOT NULL,
  category_id text NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id text NOT NULL,
  product_id text NOT NULL,
  category_id text NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  catalog_price numeric(10, 2) NOT NULL CHECK (catalog_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
    ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.orders (
  org_id text NOT NULL,
  order_id text NOT NULL,
  customer_id text NOT NULL,
  order_date date NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
    ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.order_items (
  org_id text NOT NULL,
  order_id text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  product_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id)
    ON DELETE RESTRICT,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS products_org_category_idx
  ON public.products (org_id, category_id);

CREATE INDEX IF NOT EXISTS orders_org_customer_date_idx
  ON public.orders (org_id, customer_id, order_date);

CREATE INDEX IF NOT EXISTS orders_org_date_idx
  ON public.orders (org_id, order_date);

CREATE INDEX IF NOT EXISTS order_items_org_product_idx
  ON public.order_items (org_id, product_id);

-- Populate canonical 3NF records for demo-org.
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
  org_id,
  'cust-' || substr(md5(customer_email), 1, 8) AS customer_id,
  customer_name,
  customer_email,
  customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_email, order_date DESC, order_ref DESC
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO public.categories (org_id, category_id, name)
SELECT DISTINCT
  org_id,
  'cat-' || substr(md5(category_name), 1, 8) AS category_id,
  category_name
FROM staging.order_lines_2nf
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
SELECT DISTINCT ON (l.org_id, l.product_name)
  l.org_id,
  'prod-' || substr(md5(l.product_name), 1, 8) AS product_id,
  c.category_id,
  l.product_name,
  l.unit_price
FROM staging.order_lines_2nf l
INNER JOIN public.categories c
  ON c.org_id = l.org_id AND c.name = l.category_name
ORDER BY l.org_id, l.product_name, l.unit_price DESC
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
SELECT
  o.org_id,
  o.order_ref,
  c.customer_id,
  o.order_date
FROM staging.orders_2nf o
INNER JOIN public.customers c
  ON c.org_id = o.org_id AND c.email = o.customer_email
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT
  l.org_id,
  l.order_ref,
  l.line_no,
  p.product_id,
  l.quantity,
  l.unit_price
FROM staging.order_lines_2nf l
INNER JOIN public.products p
  ON p.org_id = l.org_id AND p.name = l.product_name
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;
