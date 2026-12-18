-- Activity flow: add the Inward Inspection node type (work-center scheduled).
-- Legacy types stay allowed so existing versions keep loading; the builder no longer creates them.

ALTER TABLE activity_flow_nodes
  DROP CONSTRAINT IF EXISTS activity_flow_nodes_activity_type_check;

ALTER TABLE activity_flow_nodes
  ADD CONSTRAINT activity_flow_nodes_activity_type_check
  CHECK (activity_type IN (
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

NOTIFY pgrst, 'reload schema';
