-- Dashboard prize card (M3, D69): Elena's text of 2026-10-26, the card linked to the Official
-- Rules. The draw date says "on or about", as the Official Rules do. Data only. Replaces only the
-- original placeholder, so it never overwrites a text edited afterwards (the M4 admin page edits
-- this row). Safe to run twice.
update app.content_config
set value = jsonb_build_object(
  'headline', 'This Could Be You',
  'text', 'Every entry brings you closer to a luxury journey for two, worth up to $45,000 and shaped around the places you''ve always wanted to see. Or take $20,000 cash. Winner drawn on or about July 14, 2027.',
  'trip_url', '/official-rules'
)
where key = 'prize'
  and value->>'headline' = 'A luxury travel experience (ARV up to $45,000) or $20,000 cash';
