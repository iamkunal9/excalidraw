-- Scenes are now stored gzipped (a BLOB in `data`; older rows stay JSON text
-- until their next save), so what search and listings read from the scene is
-- kept in columns of its own.
ALTER TABLE drawings ADD COLUMN element_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE drawings ADD COLUMN search_text TEXT NOT NULL DEFAULT '';

UPDATE drawings SET
  element_count = COALESCE(json_array_length(data, '$.elements'), 0),
  search_text = COALESCE((
    SELECT substr(group_concat(json_extract(e.value, '$.text'), char(10)), 1, 20000)
    FROM json_each(data, '$.elements') AS e
    WHERE json_extract(e.value, '$.text') IS NOT NULL
      AND json_extract(e.value, '$.text') != ''
      AND COALESCE(json_extract(e.value, '$.isDeleted'), 0) = 0
  ), '')
WHERE typeof(data) = 'text' AND json_valid(data);
