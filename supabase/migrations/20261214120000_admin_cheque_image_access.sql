-- Allow admins to generate signed links for private cheque evidence only.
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