-- Step 11: Durable order-submission idempotency key for submit_draft retries.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS orders_org_id_idempotency_key_uidx
  ON public.orders (org_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
