-- Move embedded assistant content into session_part, the layout newer OpenCode
-- databases use. Apply to a populated fixture; results must not change.
CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
CREATE INDEX session_part_session_message_idx ON session_part (session_id, message_id, ordinal);
INSERT INTO session_part
  SELECT m.id, m.session_id, c.key, json_extract(c.value, '$.type'), NULL, m.time_created, m.time_updated, c.value
  FROM session_message m, json_each(m.data, '$.content') c
  WHERE m.type = 'assistant' AND json_valid(m.data) AND c.type = 'object';
UPDATE session_message SET data = json_set(data, '$.content', json('[]')) WHERE type = 'assistant' AND json_valid(data);
