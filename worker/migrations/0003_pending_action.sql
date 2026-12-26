-- Persist staged confirmation payloads for calendar/regulation/municipality/census reconfigurations
ALTER TABLE groups ADD COLUMN pending_action_json TEXT;
