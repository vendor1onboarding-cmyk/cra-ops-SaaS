-- ============================================================================
-- CRA OPS install kit
-- Storage bootstrap
-- ============================================================================

-- The source dump did not include storage schema objects because Supabase-managed storage
-- is not directly dumpable from the linked role in this environment.
-- These buckets are required by the application and are recreated here explicitly.

-- Issue photo evidence bucket used by operational workflows.
INSERT INTO storage.buckets (id, name, public)
VALUES ('issue-photos', 'issue-photos', false)
ON CONFLICT (id) DO NOTHING;

-- EOD signature bucket used for close-of-day approvals and attestations.
INSERT INTO storage.buckets (id, name, public)
VALUES ('eod-signatures', 'eod-signatures', false)
ON CONFLICT (id) DO NOTHING;

-- Keep issue-photos private; admins can read cheque evidence through signed URLs.
DROP POLICY IF EXISTS "Admins can view cheque images" ON storage.objects;
CREATE POLICY "Admins can view cheque images"
	ON storage.objects FOR SELECT TO authenticated
	USING (
		bucket_id = 'issue-photos'
		AND (storage.foldername(name))[1] = 'cheque-images'
		AND EXISTS (
			SELECT 1
			FROM public.profiles p
			WHERE p.id = auth.uid() AND p.role = 'admin'
		)
	);

