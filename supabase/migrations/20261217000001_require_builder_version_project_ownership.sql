-- Keep checkpoint writes scoped to projects owned by the authenticated user.
ALTER POLICY "builder_versions_owner_all" ON public.builder_versions
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1
      FROM public.builder_projects AS project
      WHERE project.id = builder_versions.project_id
        AND project.user_id = builder_versions.user_id
    )
  );
