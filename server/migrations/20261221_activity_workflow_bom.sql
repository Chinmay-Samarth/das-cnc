-- Activity Work Flow absorbs the BOM:
--   1. "Raw Materials" card type (one per component flow; backflush reads the BOM).
--   2. One BOM drawing image per component.

ALTER TABLE activity_flow_nodes
  DROP CONSTRAINT IF EXISTS activity_flow_nodes_activity_type_check;

ALTER TABLE activity_flow_nodes
  ADD CONSTRAINT activity_flow_nodes_activity_type_check
  CHECK (activity_type IN (
    'raw_material',
    'machining',
    'inward_inspection',
    'inspection',
    'outsource',
    'assembly',
    'firewall',
    'packing',
    'dispatch',
    'note',
    'outsource_inward',
    'material_issue',
    'storage'
  ));

CREATE UNIQUE INDEX IF NOT EXISTS activity_flow_nodes_one_raw_material
  ON activity_flow_nodes (flow_version_id)
  WHERE activity_type = 'raw_material';

CREATE TABLE IF NOT EXISTS public.component_bom_images (
  master_record_id uuid PRIMARY KEY REFERENCES public.master_records (id) ON DELETE CASCADE,
  image_url text NOT NULL,
  file_name text,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Only the server (service key) touches this table; no client policies.
ALTER TABLE public.component_bom_images ENABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';
