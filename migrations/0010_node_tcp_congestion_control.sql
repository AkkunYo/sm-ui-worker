-- NULL means the most recent heartbeat did not report a TCP default.
-- Older Workers ignore this nullable column, so a code rollback can leave it in place.
ALTER TABLE nodes ADD COLUMN tcp_congestion_control TEXT;
