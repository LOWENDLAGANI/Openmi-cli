-- A binding belongs to the owner of its builder project.
ALTER POLICY "builder_project_backends_owner_all"
  ON public.builder_project_backends
  USING (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1
      FROM public.builder_projects AS project
      WHERE project.id = builder_project_backends.project_id
        AND project.user_id = builder_project_backends.user_id
    )
  )
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1
      FROM public.builder_projects AS project
      WHERE project.id = builder_project_backends.project_id
        AND project.user_id = builder_project_backends.user_id
    )
  );

-- Release project keys occupied under the previous policy. Do not transfer
-- backend settings from a different user to the project owner.
DELETE FROM public.builder_project_backends AS backend
USING public.builder_projects AS project
WHERE backend.project_id = project.id
  AND backend.user_id <> project.user_id;
