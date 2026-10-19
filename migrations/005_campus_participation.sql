alter table public.drive_registrations
  add column if not exists selection_status text not null default 'not_selected';

alter table public.drive_registrations
  drop constraint if exists drive_registrations_selection_status_check;

alter table public.drive_registrations
  add constraint drive_registrations_selection_status_check
  check (selection_status in ('selected','not_selected'));

create index if not exists registrations_drive_attendance_idx
  on public.drive_registrations(drive_id,attendance_status,selection_status);
