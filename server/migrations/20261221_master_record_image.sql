-- One display image per dynamic master record (like the employee photo).
ALTER TABLE public.master_records ADD COLUMN IF NOT EXISTS image_url text;

NOTIFY pgrst, 'reload schema';
