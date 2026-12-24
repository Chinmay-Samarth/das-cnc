-- Missing punch-outs now show on the employee attendance calendar instead of the alert inbox.
UPDATE notifications
SET status = 'dismissed'
WHERE type = 'open_punch_out'
  AND status <> 'dismissed';
