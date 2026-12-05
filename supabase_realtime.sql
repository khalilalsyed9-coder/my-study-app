-- شغّله مرة واحدة في Supabase > SQL Editor (لتفعيل التحديث الحي في الموقع)
do $$
begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'app_data') then
    alter publication supabase_realtime add table public.app_data;
  end if;
end $$;
