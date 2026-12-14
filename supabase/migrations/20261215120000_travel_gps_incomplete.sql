ALTER TABLE public.travel_logs
  ADD COLUMN IF NOT EXISTS gps_incomplete boolean NOT NULL DEFAULT false;