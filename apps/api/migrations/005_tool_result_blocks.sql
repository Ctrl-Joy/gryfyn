-- Stage 3: tool results with images (browser screenshots). When set, these content blocks are what the model
-- receives for the call; `result` keeps the text part for search and display.
ALTER TABLE agent_tool_calls ADD COLUMN result_blocks jsonb;
