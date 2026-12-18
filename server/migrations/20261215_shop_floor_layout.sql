-- Shop floor view: saved tile position for each work center on its floor canvas.
-- Positions are percentages (0-100) of the canvas; the floor itself is always
-- computed from the majority of the work center's machine locations.

CREATE TABLE IF NOT EXISTS public.shop_floor_layout (
  work_center_id uuid PRIMARY KEY REFERENCES public.work_centers (id) ON DELETE CASCADE,
  pos_x real NOT NULL DEFAULT 0 CHECK (pos_x >= 0 AND pos_x <= 100),
  pos_y real NOT NULL DEFAULT 0 CHECK (pos_y >= 0 AND pos_y <= 100),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.shop_floor_layout ENABLE ROW LEVEL SECURITY;
