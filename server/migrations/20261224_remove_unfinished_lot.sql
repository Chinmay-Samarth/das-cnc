-- Retire the 'unfinished_lot' item category.
-- Work in progress is now read from production_lots by activity-flow node; no WIP stock bucket remains.

UPDATE girn_items
SET item_category = 'component'
WHERE item_category = 'unfinished_lot';

DELETE FROM inventory_ledger WHERE item_category = 'unfinished_lot';
DELETE FROM inventory_stock WHERE item_category = 'unfinished_lot';
