-- Step 12: Add 'enqueueing' state to public.imports for two-phase durable enqueueing.
ALTER TABLE public.imports
  DROP CONSTRAINT IF EXISTS imports_status_check;

ALTER TABLE public.imports
  ADD CONSTRAINT imports_status_check CHECK (
    status IN (
      'enqueueing',
      'queued',
      'processing',
      'completed',
      'completed_with_errors',
      'failed',
      'refused'
    )
  );
