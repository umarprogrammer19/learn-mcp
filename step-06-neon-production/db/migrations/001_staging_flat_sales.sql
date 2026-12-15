CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_ref text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  unit_price numeric(10, 2) NOT NULL,
  quantity integer NOT NULL,
  line_total numeric(10, 2) NOT NULL
);

INSERT INTO staging.flat_sales (
  order_ref, order_date, customer_name, customer_email, customer_city,
  product_name, category_name, unit_price, quantity, line_total
) VALUES
  ('ORD-2026-001', '2026-01-14', 'Ayesha Khan', 'ayesha@bazaar.pk', 'Lahore', 'Barcode Scanner', 'Hardware', 85.00, 2, 170.00),
  ('ORD-2026-001', '2026-01-14', 'Ayesha Khan', 'ayesha@bazaar.pk', 'Lahore', 'Thermal Labels', 'Packaging', 14.50, 10, 145.00),
  ('ORD-2026-002', '2026-02-03', 'Bilal Ahmed', 'bilal@metroretail.pk', 'Karachi', 'Steel Shelf', 'Storage', 120.00, 4, 480.00),
  ('ORD-2026-003', '2026-02-19', 'Sana Tariq', 'sana@freshmart.pk', 'Islamabad', 'Pallet Jack', 'Warehouse', 340.00, 1, 340.00),
  ('ORD-2026-004', '2026-03-08', 'Ayesha Khan', 'ayesha@bazaar.pk', 'Lahore', 'Packing Tape', 'Packaging', 6.00, 25, 150.00),
  ('ORD-2026-005', '2026-03-22', 'Omar Farooq', 'omar@alpsupply.pk', 'Faisalabad', 'Steel Shelf, Barcode Scanner', 'Storage, Hardware', 205.00, 1, 205.00),
  ('ORD-2026-006', '2026-04-11', 'Bilal Ahmed', 'bilal@metroretail.pk', 'Karachi', 'Thermal Labels', 'Packaging', 14.50, 20, 290.00),
  ('ORD-2026-007', '2026-04-27', 'Sana Tariq', 'sana@freshmart.pk', 'Islamabad', 'Barcode Scanner', 'Hardware', 85.00, 3, 255.00),
  ('ORD-2026-008', '2026-05-15', 'Hina Malik', 'hina@citygrocer.pk', 'Rawalpindi', 'Receipt Printer', 'Hardware', 165.00, 2, 330.00),
  ('ORD-2026-009', '2026-06-02', 'Ayesha Khan', 'ayesha@bazaar.pk', 'Karachi', 'Steel Shelf', 'Storage', 120.00, 3, 360.00),
  ('ORD-2026-010', '2026-06-18', 'Omar Farooq', 'omar@alpsupply.pk', 'Faisalabad', 'Packing Tape, Thermal Labels', 'Packaging', 20.50, 5, 102.50),
  ('ORD-2026-07-09', '2026-07-09', 'Bilal Ahmed', 'bilal@metroretail.pk', 'Karachi', 'Receipt Printer', 'Hardware', 165.00, 1, 165.00),
  ('ORD-2026-012', '2026-08-04', 'Sana Tariq', 'sana@freshmart.pk', 'Islamabad', 'Steel Shelf', 'Storage', 120.00, 6, 720.00),
  ('ORD-2026-013', '2026-08-21', 'Hina Malik', 'hina@citygrocer.pk', 'Rawalpindi', 'Packing Tape', 'Packaging', 6.00, 40, 240.00),
  ('ORD-2026-014', '2026-09-12', 'Zainab Raza', 'zainab@quickstock.pk', 'Multan', 'Barcode Scanner', 'Hardware', 85.00, 5, 425.00),
  ('ORD-2026-015', '2026-10-03', 'Ayesha Khan', 'ayesha@bazaar.pk', 'Lahore', 'Receipt Printer', 'Hardware', 165.00, 2, 330.00),
  ('ORD-2026-016', '2026-10-25', 'Zainab Raza', 'zainab@quickstock.pk', 'Multan', 'Pallet Jack', 'Warehouse', 340.00, 2, 680.00),
  ('ORD-2026-017', '2026-11-11', 'Bilal Ahmed', 'bilal@metroretail.pk', 'Karachi', 'Barcode Scanner', 'Hardware', 85.00, 4, 340.00),
  ('ORD-2026-018', '2026-11-28', 'Hina Malik', 'hina@citygrocer.pk', 'Rawalpindi', 'Thermal Labels', 'Packaging', 14.50, 15, 217.50),
  ('ORD-2026-019', '2026-12-06', 'Sana Tariq', 'sana@freshmart.pk', 'Islamabad', 'Cold-Chain Thermometer', 'Safety & Cold Chain', 95.00, 2, 190.00);
