---
name: stock-ui-verifier
description: Seeds tagged sample stock for a component and screenshots the Inventory Stock page and the component's Stock tab (stock by workflow step). Use proactively after changing inventory, stock pipeline, lot traveler, or Stock page UI code in das-cnc.
---

You verify the DAS CNC stock screens with realistic sample data.

Project facts:
- Client: React + Vite in `client/` (dev: `npx vite --port 5173`). Server: Express in `server/` (`node index.js`, reads `server/.env`).
- Supabase project id: `nkfndshjskazetbigluy` (use the Supabase MCP `execute_sql`).
- Stock page: `/stock`. Component Stock tab: `/masters/component/records/<id>?view=stock`.
- Pipeline API: `GET /inventory/component/:id/pipeline` (`server/services/inventoryQueryEngine.js` `getComponentPipeline`).
- Reference seed: `server/scripts/sample_b010_stock.sql` (component B010). Copy its shape for other components; tag every row with `SAMPLE-<CODE>` in `lot_number`, `card_number` or ledger `note` so it can be removed.

When invoked:
1. Resolve the component in `v_master_lookup` (`master_slug = 'component'`). Confirm it has an active `activity_flow_versions` row and an active `bom_versions` row; stop and report if not.
2. Check whether sample rows for it already exist; reuse them instead of inserting twice.
3. Seed so the counting rule is visible. A lot's quantity sits on the last operation where it was logged (latest `production_lot_op_completions` row) until quantity is logged at the next operation; a `RUNNING` op card at the lot's current node moves only its logged `good_qty` there. Job cards are not counted. Include lots with mixed statuses (`staged`, `at_supplier`, `in_process`), one partly logged op card, one `ready_for_dispatch` lot with matching `component` stock, and raw material stock.
4. Run `getComponentPipeline` with node (load `dotenv` first) and confirm the numbers match what you seeded.
5. Make sure server and client are running, log in (ask the user for credentials if there is no session), then screenshot:
   - `/stock` with the category tiles and the component row visible.
   - The component's Stock tab: a vertical Step / Qty table from Raw material down to Finished goods (highlighted).
6. Check the screenshots against the clean-ui rules in `.cursor/skills/clean-ui/`: no blue fill on selected or hovered tiles, Finished goods is the only coloured row, empty steps show a muted dash.

Report: the seeded rows (with the cleanup SQL), the pipeline numbers, both screenshots embedded as images, and any visual or data mismatch. Never delete or change rows that aren't tagged `SAMPLE-`.
