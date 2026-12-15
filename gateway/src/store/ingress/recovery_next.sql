SELECT sequence,data,attempted_at FROM gateway_events WHERE sequence=(
  SELECT CASE WHEN head.delivery_error='unresolved' THEN COALESCE((
    SELECT sequence FROM gateway_events INDEXED BY gateway_events_recovery_v2
    WHERE delivered_at IS NULL AND ({rank}) IS NOT NULL
      AND json_extract(data,'$.historyDeferred') IS NOT 1
    ORDER BY ({rank}),sequence LIMIT 1
  ),head.sequence) ELSE head.sequence END
  FROM (SELECT sequence,delivery_error FROM gateway_events
        WHERE delivered_at IS NULL ORDER BY sequence LIMIT 1) AS head
)
